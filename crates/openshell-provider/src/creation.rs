// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Creates that are safe to send again. Each create carries a request ID, and
//! OpenShell admits one execution per ID: the same request sent again returns
//! the object the first one created, or runs it if the first never arrived.
//! So a create whose reply is lost is sent again until the gateway confirms
//! or refuses it, and OpenTofu records the object's identity.
//! See OpenShell's [durable request admission](https://github.com/ai-openshell/openshell/blob/2b9b535669d7348d109ca3193a8114eb30d53435/docs/sdk/api-errors.mdx#durable-request-admission).

use nemoclaw_backend::ObservationError;
use openshell_sdk::raw::proto;
use std::{future::Future, time::Duration};

/// How long a create whose outcome is unknown is sent again: long enough for
/// a gateway to restart.
pub(super) const RETRY_WINDOW: Duration = Duration::from_secs(60);
/// A create that the gateway neither confirmed nor refused.
pub(super) const UNCONFIRMED: &str = "OpenShell did not confirm whether the create took effect; apply the same configuration again to bind the object it may have created";
/// The attempt with this ID is admitted but has no result yet.
const OUTCOME_UNCERTAIN: &str = "REQUEST_OUTCOME_UNCERTAIN";
/// The gateway can't admit request IDs on the method; no work was started.
const REPLAY_UNAVAILABLE: &str = "REQUEST_REPLAY_UNAVAILABLE";

/// A create request, which carries a request ID.
pub(super) trait Create: Clone {
    fn request_id(&mut self) -> &mut String;
}

macro_rules! create {
    ($($request:ty),*) => {$(
        impl Create for $request {
            fn request_id(&mut self) -> &mut String {
                &mut self.request_id
            }
        }
    )*};
}
create!(
    proto::CreateWorkspaceRequest,
    proto::ImportProviderProfilesRequest,
    proto::CreateProviderRequest,
    proto::CreateSandboxRequest
);

/// A new request ID: a random UUID, as OpenShell requires.
fn request_id() -> Result<String, ObservationError> {
    let mut bytes = [0_u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| ObservationError::Incomplete)?;
    // Version 4, RFC 9562 variant.
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    Ok(format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    ))
}

/// The gateway's reason for a failure, from its error details.
fn reason(status: &tonic::Status) -> Option<String> {
    openshell_core::rpc_error::decode_details(status)?
        .error_info()
        .map(|info| info.reason.clone())
}

/// The least time the gateway asks a client to wait before it retries.
fn retry_delay(status: &tonic::Status) -> Duration {
    openshell_core::rpc_error::decode_details(status)
        .and_then(|details| details.retry_info()?.retry_delay)
        .unwrap_or_default()
}

/// Whether `status` leaves the create's outcome unknown: the gateway may have
/// committed it while the reply was lost or cut short, or an attempt with the
/// same ID is admitted without a result yet. A refused TLS handshake reaches
/// no gateway; it is a configuration error.
fn unknown_outcome(status: &tonic::Status) -> bool {
    use tonic::Code;
    match status.code() {
        Code::Unavailable
        | Code::DeadlineExceeded
        | Code::Cancelled
        | Code::Unknown
        | Code::Internal
        | Code::DataLoss => nemoclaw_openshell::tls_failure(status).is_none(),
        Code::FailedPrecondition => reason(status).as_deref() == Some(OUTCOME_UNCERTAIN),
        _ => false,
    }
}

/// Send `message` with a new request ID, and send it again with that ID while
/// its outcome stays unknown, for up to `window`, waiting at least as long as
/// the gateway asks between attempts. `send` makes one attempt.
///
/// `rejection` reports a failure of an attempt whose outcome is known. After
/// an attempt with an unknown outcome, no later failure shows that nothing was
/// created, so the create fails as [`UNCONFIRMED`].
///
/// A gateway can refuse a request ID before it starts any work: without stable
/// key material, it refuses them on sandbox, provider, and profile creates, and
/// it refuses a caller that holds as many admissions as it allows, a request
/// over 4 MiB, or one that finds its admission workers busy. The create is then
/// sent without one, as before request IDs, and a reply it loses isn't sent
/// again.
pub(super) async fn create<T, R, Fut>(
    mut message: T,
    window: Duration,
    rejection: impl Fn(&tonic::Status) -> ObservationError,
    send: impl Fn(T) -> Fut,
) -> Result<R, ObservationError>
where
    T: Create,
    Fut: Future<Output = Result<R, tonic::Status>>,
{
    *message.request_id() = request_id()?;
    let deadline = tokio::time::Instant::now() + window;
    let mut delay = Duration::from_millis(250);
    let mut unknown = false;
    let mut first = true;
    loop {
        let status = match send(message.clone()).await {
            Ok(reply) => return Ok(reply),
            Err(status) => status,
        };
        if std::mem::take(&mut first)
            && (status.code() == tonic::Code::ResourceExhausted
                || reason(&status).as_deref() == Some(REPLAY_UNAVAILABLE))
        {
            message.request_id().clear();
            continue;
        }
        if unknown_outcome(&status) && !message.request_id().is_empty() {
            unknown = true;
            delay = delay.max(retry_delay(&status));
            if tokio::time::Instant::now() + delay <= deadline {
                tokio::time::sleep(delay).await;
                delay = (delay * 2).min(Duration::from_secs(4));
                continue;
            }
        }
        return Err(if unknown {
            ObservationError::Backend(UNCONFIRMED)
        } else {
            rejection(&status)
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    fn uncertain() -> tonic::Status {
        openshell_core::rpc_error::failed_precondition(OUTCOME_UNCERTAIN, "admitted")
    }

    /// Answer each attempt from `replies` in turn, recording its request ID.
    async fn run(
        replies: Vec<Result<(), tonic::Status>>,
    ) -> (Result<(), ObservationError>, Vec<String>) {
        let sent = Arc::new(Mutex::new(Vec::new()));
        let replies = Mutex::new(replies.into_iter());
        let result = create(
            proto::CreateWorkspaceRequest::default(),
            RETRY_WINDOW,
            nemoclaw_openshell::remote_error,
            |message: proto::CreateWorkspaceRequest| {
                sent.lock().unwrap().push(message.request_id);
                let reply = replies.lock().unwrap().next().unwrap_or(Err(uncertain()));
                async move { reply }
            },
        )
        .await;
        let sent = sent.lock().unwrap().clone();
        (result, sent)
    }

    #[test]
    fn request_ids_are_random_uuids() {
        let first = request_id().unwrap();
        assert_eq!(first.len(), 36);
        assert_eq!(first.matches('-').count(), 4);
        assert_eq!(&first[14..15], "4");
        assert!("89ab".contains(&first[19..20]));
        assert_ne!(first, request_id().unwrap());
    }

    #[tokio::test(start_paused = true)]
    async fn a_lost_reply_is_sent_again_with_its_request_id() {
        let (result, sent) = run(vec![
            Err(tonic::Status::unavailable("reply lost")),
            Err(uncertain()),
            Ok(()),
        ])
        .await;
        assert_eq!(result, Ok(()));
        assert_eq!(sent.len(), 3);
        assert!(sent.iter().all(|id| *id == sent[0] && id.len() == 36));
    }

    #[tokio::test(start_paused = true)]
    async fn the_gateway_s_retry_delay_is_waited_out() {
        let started = tokio::time::Instant::now();
        let busy = openshell_core::rpc_error::unavailable(
            "MUTATION_LOCK_TIMEOUT",
            "busy",
            Duration::from_secs(5),
        );
        let (result, sent) = run(vec![Err(busy), Ok(())]).await;
        assert_eq!(result, Ok(()));
        assert_eq!(sent.len(), 2);
        assert!(started.elapsed() >= Duration::from_secs(5));
    }

    #[tokio::test(start_paused = true)]
    async fn a_known_outcome_is_not_sent_again() {
        for status in [
            tonic::Status::already_exists("collision"),
            tonic::Status::invalid_argument("invalid"),
            tonic::Status::permission_denied("denied"),
        ] {
            let (result, sent) = run(vec![Err(status.clone())]).await;
            assert_eq!(result, Err(nemoclaw_openshell::remote_error(&status)));
            assert_eq!(sent.len(), 1);
        }
    }

    /// After an attempt whose outcome is unknown, a refusal of a later one
    /// doesn't show that nothing was created.
    #[tokio::test(start_paused = true)]
    async fn an_outcome_that_stays_unknown_fails_as_unconfirmed() {
        let started = tokio::time::Instant::now();
        let (result, sent) = run(vec![Err(tonic::Status::deadline_exceeded("slow"))]).await;
        assert_eq!(result, Err(ObservationError::Backend(UNCONFIRMED)));
        assert!(started.elapsed() <= RETRY_WINDOW);
        assert!(sent.len() > 2 && sent.iter().all(|id| *id == sent[0]));
        let (result, _) = run(vec![
            Err(tonic::Status::unavailable("reply lost")),
            Err(tonic::Status::unauthenticated("expired")),
        ])
        .await;
        assert_eq!(result, Err(ObservationError::Backend(UNCONFIRMED)));
    }

    #[tokio::test(start_paused = true)]
    async fn a_gateway_that_cannot_admit_request_ids_gets_the_create_without_one() {
        let refused =
            openshell_core::rpc_error::failed_precondition(REPLAY_UNAVAILABLE, "no key material");
        for refusal in [
            refused.clone(),
            tonic::Status::resource_exhausted("caller has reached the admission limit"),
        ] {
            let (result, sent) = run(vec![Err(refusal), Ok(())]).await;
            assert_eq!(result, Ok(()));
            assert_eq!(sent.len(), 2);
            assert!(sent[1].is_empty());
        }
        // Without an ID, a lost reply isn't sent again.
        let (result, sent) = run(vec![
            Err(refused),
            Err(tonic::Status::unavailable("reply lost")),
        ])
        .await;
        assert_eq!(result, Err(ObservationError::Transport));
        assert_eq!(sent.len(), 2);
    }
}
