// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use super::Failure;
use reqwest::{Error, StatusCode};
use std::{
    error::Error as StdError,
    io::{self, ErrorKind},
    time::{Duration, SystemTime},
};
use tokio::time::{Instant, sleep_until, timeout_at};

#[cfg(test)]
mod tests;

const MAX_ATTEMPTS: u8 = 3;

pub(super) struct FailedAttempt {
    pub(super) failure: Failure,
    pub(super) request_id: Option<String>,
    // None stops retries. Zero asks for backoff without a server-specified delay.
    pub(super) retry_after: Option<Duration>,
}

pub(super) fn retryable_status(status: StatusCode) -> bool {
    matches!(
        status,
        StatusCode::TOO_MANY_REQUESTS
            | StatusCode::INTERNAL_SERVER_ERROR
            | StatusCode::BAD_GATEWAY
            | StatusCode::SERVICE_UNAVAILABLE
            | StatusCode::GATEWAY_TIMEOUT
    )
}

pub(super) fn retryable_transport(error: &Error) -> bool {
    error.is_timeout() || retryable_socket_error(error)
}

// A connection error can also be a TLS or DNS error. Only retry known
// transient socket errors, including ones wrapped by the TLS connector.
fn retryable_socket_error(mut cause: &(dyn StdError + 'static)) -> bool {
    loop {
        let io_error = cause.downcast_ref::<io::Error>();
        if io_error.is_some_and(|error| {
            matches!(
                error.kind(),
                ErrorKind::ConnectionAborted
                    | ErrorKind::ConnectionRefused
                    | ErrorKind::ConnectionReset
                    | ErrorKind::BrokenPipe
                    | ErrorKind::TimedOut
                    | ErrorKind::UnexpectedEof
            )
        }) {
            return true;
        }
        let Some(source) = io_error
            .and_then(io::Error::get_ref)
            .map(|error| error as _)
            .or_else(|| cause.source())
        else {
            return false;
        };
        cause = source;
    }
}

pub(super) fn retry_after(value: &str, now: SystemTime) -> Option<Duration> {
    let value = value.trim();
    if !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit()) {
        return Some(Duration::from_secs(value.parse().unwrap_or(u64::MAX)));
    }
    let date = httpdate::parse_http_date(value).ok()?;
    Some(date.duration_since(now).unwrap_or_default())
}

fn backoff(attempts: u8, jitter: u16) -> Duration {
    // Equal jitter keeps a minimum delay while spreading concurrent retries.
    let base_ms = 200_u64 << (attempts - 1);
    let jitter_ms = base_ms * u64::from(jitter) / (u64::from(u16::MAX) + 1);
    Duration::from_millis(base_ms + jitter_ms)
}

pub(super) async fn read<F>(
    deadline: Instant,
    mut attempt: impl FnMut() -> F,
) -> Result<Vec<u8>, (FailedAttempt, u8)>
where
    F: Future<Output = Result<Vec<u8>, FailedAttempt>>,
{
    let timed_out = || FailedAttempt {
        failure: Failure::Deadline(super::RESOLUTION_LIMIT),
        request_id: None,
        retry_after: None,
    };
    if Instant::now() >= deadline {
        return Err((timed_out(), 0));
    }
    let mut attempts = 0;
    loop {
        attempts += 1;
        let error = match timeout_at(deadline, attempt()).await {
            Ok(Ok(bytes)) if Instant::now() < deadline => return Ok(bytes),
            Ok(Err(error)) => error,
            Ok(Ok(_)) | Err(_) => return Err((timed_out(), attempts)),
        };
        let Some(retry_after) = error.retry_after.filter(|_| attempts < MAX_ATTEMPTS) else {
            return Err((error, attempts));
        };
        let mut random = [0; 2];
        if getrandom::fill(&mut random).is_err() {
            random = [0; 2];
        }
        let delay = retry_after.max(backoff(attempts, u16::from_ne_bytes(random)));
        let now = Instant::now();
        if delay >= deadline.saturating_duration_since(now) {
            return Err((error, attempts));
        }
        sleep_until(now + delay).await;
        if Instant::now() >= deadline {
            return Err((error, attempts));
        }
    }
}
