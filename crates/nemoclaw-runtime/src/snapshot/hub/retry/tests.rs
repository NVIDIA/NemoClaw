// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use std::{cell::Cell, future, time::UNIX_EPOCH};

fn unavailable(wait: Duration) -> FailedAttempt {
    FailedAttempt {
        failure: Failure::Status(StatusCode::SERVICE_UNAVAILABLE),
        request_id: None,
        retry_after: Some(wait),
    }
}

#[tokio::test(start_paused = true)]
async fn waits_for_retry_after_within_the_deadline() {
    let start = Instant::now();
    let wait = Duration::from_secs(3);
    let deadline = start + Duration::from_secs(4);
    let mut attempts = Vec::new();
    let bytes = read(deadline, || {
        attempts.push(Instant::now());
        future::ready(if attempts.len() == 1 {
            Err(unavailable(wait))
        } else {
            Ok(b"metadata".to_vec())
        })
    })
    .await
    .map_err(|(error, attempts)| (error.failure, attempts))
    .unwrap();

    assert_eq!(bytes.as_slice(), b"metadata");
    assert_eq!(attempts.len(), 2);
    assert!((start + wait..deadline).contains(&attempts[1]));
}

#[tokio::test(start_paused = true)]
async fn stops_when_retry_after_leaves_no_time_for_another_request() {
    let start = Instant::now();
    let budget = Duration::from_secs(3);
    for wait in [budget, budget * 2] {
        let mut sent = 0;
        let (error, attempts) = read(start + budget, || {
            sent += 1;
            future::ready(Err(unavailable(wait)))
        })
        .await
        .unwrap_err();

        assert_eq!(sent, 1);
        assert_eq!(attempts, 1);
        assert_eq!(
            error.failure,
            Failure::Status(StatusCode::SERVICE_UNAVAILABLE)
        );
        assert_eq!(Instant::now(), start);
    }
}

#[tokio::test(start_paused = true)]
async fn reports_the_last_failure_when_attempts_run_out() {
    let responses = [
        (StatusCode::SERVICE_UNAVAILABLE, "first"),
        (StatusCode::BAD_GATEWAY, "second"),
        (StatusCode::GATEWAY_TIMEOUT, "last"),
    ];
    let mut responses = responses.into_iter();
    let mut sent = Vec::new();
    let (error, attempts) = read(Instant::now() + Duration::from_secs(10), || {
        sent.push(Instant::now());
        let (status, request_id) = responses.next().expect("too many requests");
        future::ready(Err(FailedAttempt {
            failure: Failure::Status(status),
            request_id: Some(request_id.into()),
            retry_after: Some(Duration::ZERO),
        }))
    })
    .await
    .unwrap_err();

    assert_eq!(attempts, 3);
    assert_eq!(error.failure, Failure::Status(StatusCode::GATEWAY_TIMEOUT));
    assert_eq!(error.request_id.as_deref(), Some("last"));
    assert!(
        (Duration::from_millis(200)..=Duration::from_millis(400)).contains(&(sent[1] - sent[0]))
    );
    assert!(
        (Duration::from_millis(400)..=Duration::from_millis(800)).contains(&(sent[2] - sent[1]))
    );
}

#[tokio::test(start_paused = true)]
async fn stops_an_in_flight_retry_at_the_original_deadline() {
    let wait = Duration::from_secs(1);
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut sent = 0;
    let (error, attempts) = read(deadline, || {
        sent += 1;
        let first = sent == 1;
        async move {
            if first {
                return Err(unavailable(wait));
            }
            future::pending().await
        }
    })
    .await
    .unwrap_err();

    assert_eq!(sent, 2);
    assert_eq!(attempts, 2);
    assert_eq!(
        error.failure,
        Failure::Deadline(super::super::RESOLUTION_LIMIT)
    );
    assert!((deadline..deadline + wait).contains(&Instant::now()));
}

#[tokio::test(start_paused = true)]
async fn expires_when_a_response_is_ready_at_the_deadline() {
    let deadline = Instant::now() + Duration::from_secs(3);
    let (error, attempts) = read(deadline, || async {
        sleep_until(deadline).await;
        Ok(b"late metadata".to_vec())
    })
    .await
    .unwrap_err();

    assert_eq!(attempts, 1);
    assert_eq!(
        error.failure,
        Failure::Deadline(super::super::RESOLUTION_LIMIT)
    );
}

#[tokio::test(start_paused = true)]
async fn dropping_a_read_in_backoff_stops_further_requests() {
    let sent = Cell::new(0);
    let mut work = Box::pin(read(Instant::now() + Duration::from_secs(10), || {
        sent.set(sent.get() + 1);
        future::ready(Err(unavailable(Duration::from_secs(2))))
    }));

    assert!(futures_util::poll!(work.as_mut()).is_pending());
    assert_eq!(sent.get(), 1);
    drop(work);
    tokio::time::advance(Duration::from_secs(3)).await;
    assert_eq!(sent.get(), 1);
}

#[test]
fn backoff_doubles_and_jitter_stays_within_its_interval() {
    let first = backoff(1, 0);
    let second = backoff(2, 0);
    assert!(!first.is_zero());
    assert_eq!(second, first * 2);

    for (attempt, base) in [(1, first), (2, second)] {
        let spread = backoff(attempt, u16::MAX);
        assert!((base..base * 2).contains(&spread));
        assert!(spread > base);
    }
}

#[test]
fn only_selected_temporary_http_statuses_are_retryable() {
    for code in 100..=599 {
        assert_eq!(
            retryable_status(StatusCode::from_u16(code).unwrap()),
            [429, 500, 502, 503, 504].contains(&code),
            "HTTP {code}"
        );
    }
}

#[test]
fn only_known_temporary_socket_errors_are_retryable() {
    for (kind, expected) in [
        (ErrorKind::ConnectionAborted, true),
        (ErrorKind::ConnectionRefused, true),
        (ErrorKind::ConnectionReset, true),
        (ErrorKind::BrokenPipe, true),
        (ErrorKind::TimedOut, true),
        (ErrorKind::UnexpectedEof, true),
        (ErrorKind::InvalidData, false),
        (ErrorKind::InvalidInput, false),
        (ErrorKind::PermissionDenied, false),
        (ErrorKind::AddrNotAvailable, false),
        (ErrorKind::NotFound, false),
    ] {
        let error = io::Error::other(io::Error::from(kind));
        assert_eq!(retryable_socket_error(&error), expected, "{kind:?}");
    }
}

#[test]
fn retry_after_accepts_seconds_and_http_dates() {
    let now = UNIX_EPOCH + Duration::from_secs(4);
    assert_eq!(retry_after("3", now), Some(Duration::from_secs(3)));
    assert_eq!(
        retry_after("Thu, 01 Jan 1970 00:00:10 GMT", now),
        Some(Duration::from_secs(6))
    );
    assert_eq!(
        retry_after("Thu, 01 Jan 1970 00:00:00 GMT", now),
        Some(Duration::ZERO)
    );
    assert_eq!(retry_after("-3", now), None);
    assert_eq!(
        retry_after("18446744073709551616", now),
        Some(Duration::from_secs(u64::MAX))
    );
}
