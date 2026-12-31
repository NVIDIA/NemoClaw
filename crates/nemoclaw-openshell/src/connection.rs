// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! A gateway connection: a lazy authenticated channel and its bounded reads.

use crate::GatewayCapabilities;
use nemoclaw_backend::{ObservationError, Secrets};
use openshell_sdk::{EdgeAuthInterceptor, OpenShellClient};
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tonic::{
    Request,
    transport::{Certificate, Channel, ClientTlsConfig, Identity},
};

/// Settings to reach a gateway. Credential and TLS fields name environment
/// variables; their values never enter configuration.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Connection {
    /// Gateway HTTP(S) origin, without a path.
    pub endpoint: String,
    /// Variable whose value is the bearer credential.
    pub credential_env: Option<String>,
    pub tls: Option<TlsFiles>,
}

/// Variables whose values name the TLS files.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TlsFiles {
    pub ca_env: String,
    /// The client certificate and key for mutual TLS.
    pub identity: Option<IdentityFiles>,
}

/// Variables whose values name a client certificate and its key.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct IdentityFiles {
    pub certificate_env: String,
    pub key_env: String,
}

/// The TLS files a connection reads, each named by a configuration field.
#[derive(Clone, Copy)]
enum TlsFile {
    Ca,
    Certificate,
    Key,
}

impl TlsFile {
    /// The diagnostic for a file that cannot be read: the field, never the path.
    const fn unreadable(self) -> &'static str {
        match self {
            Self::Ca => "cannot read the CA file that tls.ca names",
            Self::Certificate => {
                "cannot read the client certificate file that tls.certificate names"
            }
            Self::Key => "cannot read the client key file that tls.key names",
        }
    }
}

fn read_tls(
    secrets: &dyn Secrets,
    reference: &str,
    file: TlsFile,
) -> Result<Vec<u8>, ObservationError> {
    std::fs::read(secrets.resolve(reference)?)
        .map_err(|_| ObservationError::Backend(file.unreadable()))
}

/// Configure a lazy channel without network mutation or automatic RPC retry.
/// Secret references are resolved locally; raw credentials never leave this client.
pub fn client(
    connection: &Connection,
    secrets: &dyn Secrets,
) -> Result<OpenShellClient, ObservationError> {
    let endpoint = connection.endpoint.as_str();
    nemoclaw_backend::validate_endpoint(endpoint, true).map_err(|_| ObservationError::Query)?;
    let url = url::Url::parse(endpoint).map_err(|_| ObservationError::Query)?;
    if url.scheme() == "http" && (connection.credential_env.is_some() || connection.tls.is_some()) {
        return Err(ObservationError::Authentication);
    }
    let mut channel = Channel::from_shared(endpoint.to_owned())
        .map_err(|_| ObservationError::Transport)?
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(90));
    if url.scheme() == "https" {
        let mut tls = ClientTlsConfig::new().with_native_roots();
        if let Some(references) = &connection.tls {
            // A CA alone pins the gateway's certificate without a client
            // identity, as OpenShell's own client connects to a gateway that
            // authenticates clients by token.
            let ca = read_tls(secrets, &references.ca_env, TlsFile::Ca)?;
            tls = ClientTlsConfig::new().ca_certificate(Certificate::from_pem(ca));
            if let Some(identity) = &references.identity {
                let certificate =
                    read_tls(secrets, &identity.certificate_env, TlsFile::Certificate)?;
                let key = read_tls(secrets, &identity.key_env, TlsFile::Key)?;
                tls = tls.identity(Identity::from_pem(certificate, key));
            }
        }
        channel = channel
            .tls_config(tls)
            .map_err(|_| ObservationError::Authentication)?;
    }
    let token = connection
        .credential_env
        .as_deref()
        .map(|reference| secrets.resolve(reference))
        .transpose()?;
    // ClientConfig cannot express mTLS, lazy connection, or call bounds at
    // the pinned revision. from_parts preserves those channel guarantees.
    Ok(OpenShellClient::from_parts(
        channel.connect_lazy(),
        authentication(token.as_deref())?,
    ))
}

fn authentication(token: Option<&str>) -> Result<EdgeAuthInterceptor, ObservationError> {
    let interceptor =
        EdgeAuthInterceptor::new(token, None).map_err(|_| ObservationError::Authentication)?;
    // Upstream bearer construction does not mark metadata sensitive. Keep
    // credentials out of diagnostics before handing the slot to the SDK.
    if let Some(slot) = interceptor.bearer_slot()
        && let Some(value) = slot
            .write()
            .map_err(|_| ObservationError::Authentication)?
            .as_mut()
    {
        value.set_sensitive(true);
    }
    Ok(interceptor)
}

/// A request bounded to 30 seconds.
pub fn request<T>(value: T) -> Request<T> {
    let mut request = Request::new(value);
    request.set_timeout(Duration::from_secs(30));
    request
}

pub async fn capabilities(
    client: &OpenShellClient,
) -> Result<GatewayCapabilities, ObservationError> {
    let response = tokio::time::timeout(Duration::from_secs(30), async {
        client
            .raw_grpc()
            .get_gateway_info(request(openshell_sdk::raw::proto::GetGatewayInfoRequest {}))
            .await
    })
    .await
    .map_err(|_| ObservationError::Transport)?
    .map_err(|error| remote_error(&error))?;
    response.into_inner().try_into()
}

/// Whether the gateway answers its health call. The reported status is not
/// judged: an answer shows the process serves its API.
pub async fn health(client: &OpenShellClient) -> Result<(), ObservationError> {
    tokio::time::timeout(Duration::from_secs(30), async {
        client
            .raw_grpc()
            .health(request(openshell_sdk::raw::proto::HealthRequest {}))
            .await
    })
    .await
    .map_err(|_| ObservationError::Transport)?
    .map_err(|error| remote_error(&error))?;
    Ok(())
}

const SERVER_UNTRUSTED: &str =
    "the gateway's TLS server certificate is not signed by the configured certificate authority";
const SERVER_ELSEWHERE: &str =
    "the gateway's TLS server certificate does not name the endpoint's host";
const CLIENT_REFUSED: &str = "the gateway refused the TLS client certificate";

/// Alerts a server sends when it refuses the client's certificate, or the
/// signature that proves the client holds its key.
const CLIENT_ALERTS: [rustls::AlertDescription; 8] = [
    rustls::AlertDescription::BadCertificate,
    rustls::AlertDescription::UnsupportedCertificate,
    rustls::AlertDescription::CertificateRevoked,
    rustls::AlertDescription::CertificateExpired,
    rustls::AlertDescription::CertificateUnknown,
    rustls::AlertDescription::UnknownCA,
    rustls::AlertDescription::CertificateRequired,
    rustls::AlertDescription::DecryptError,
];

/// What a refused TLS handshake says about the gateway's certificates, if
/// `error` or one of its sources is one.
///
/// Rustls errors arrive inside I/O errors, whose `source` skips the wrapped
/// error, so those are unwrapped too. An alert the server sends after the
/// handshake reaches the client as an I/O error holding only rustls's text,
/// so it is recognized by that text.
pub fn tls_failure(error: &(dyn std::error::Error + 'static)) -> Option<ObservationError> {
    use rustls::{CertificateError, Error};
    let mut next = Some(error);
    while let Some(error) = next {
        let inner = error
            .downcast_ref::<std::io::Error>()
            .and_then(std::io::Error::get_ref);
        let tls = error
            .downcast_ref::<Error>()
            .or_else(|| inner.and_then(|inner| inner.downcast_ref::<Error>()));
        let message = match tls {
            // A regenerated authority with the same name gives BadSignature.
            Some(Error::InvalidCertificate(
                CertificateError::UnknownIssuer | CertificateError::BadSignature,
            )) => Some(SERVER_UNTRUSTED),
            Some(Error::InvalidCertificate(
                CertificateError::NotValidForName | CertificateError::NotValidForNameContext { .. },
            )) => Some(SERVER_ELSEWHERE),
            Some(Error::AlertReceived(alert)) if CLIENT_ALERTS.contains(alert) => {
                Some(CLIENT_REFUSED)
            }
            Some(_) => None,
            None => inner
                .map(ToString::to_string)
                .filter(|text| {
                    CLIENT_ALERTS
                        .iter()
                        .any(|alert| *text == Error::AlertReceived(*alert).to_string())
                })
                .map(|_| CLIENT_REFUSED),
        };
        if let Some(message) = message {
            return Some(ObservationError::Backend(message));
        }
        next = error.source();
    }
    None
}

pub fn remote_error(status: &tonic::Status) -> ObservationError {
    match status.code() {
        tonic::Code::Unauthenticated => ObservationError::Authentication,
        tonic::Code::PermissionDenied => ObservationError::Permission,
        // A refused handshake is a configuration error, not an outage to wait out.
        tonic::Code::Unavailable | tonic::Code::Unknown
            if let Some(failure) = tls_failure(status) =>
        {
            failure
        }
        tonic::Code::Unavailable | tonic::Code::DeadlineExceeded | tonic::Code::Cancelled => {
            ObservationError::Transport
        }
        // A lazy tonic Channel reports connector failures as Unknown with this
        // fixed message before an RPC reaches the server.
        tonic::Code::Unknown if status.message() == "transport error" => {
            ObservationError::Transport
        }
        _ => ObservationError::Query,
    }
}

/// Gateway operations whose requests contain no credentials, so a definitive
/// rejection can report the gateway's bounded, sanitized message.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RejectableOperation {
    CreateWorkspace,
    CreateSandbox,
    ExposeService,
    UpdateConfig,
    DeleteProvider,
    DeleteProviderProfile,
    DeleteWorkspace,
}

impl RejectableOperation {
    fn name(self) -> &'static str {
        match self {
            Self::CreateWorkspace => "CreateWorkspace",
            Self::CreateSandbox => "CreateSandbox",
            Self::ExposeService => "ExposeService",
            Self::UpdateConfig => "UpdateConfig",
            Self::DeleteProvider => "DeleteProvider",
            Self::DeleteProviderProfile => "DeleteProviderProfile",
            Self::DeleteWorkspace => "DeleteWorkspace",
        }
    }
}

/// A definitive rejection of `operation` with the gateway's sanitized message;
/// any other status is classified as by [`remote_error`].
pub fn remote_rejection(
    operation: RejectableOperation,
    status: &tonic::Status,
) -> ObservationError {
    let code = match status.code() {
        tonic::Code::FailedPrecondition => "FailedPrecondition",
        tonic::Code::InvalidArgument => "InvalidArgument",
        tonic::Code::AlreadyExists => "AlreadyExists",
        tonic::Code::OutOfRange => "OutOfRange",
        tonic::Code::ResourceExhausted => "ResourceExhausted",
        _ => return remote_error(status),
    };
    ObservationError::Rejected {
        operation: operation.name(),
        code,
        detail: ObservationError::sanitized_detail(status.message()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tonic::service::Interceptor;

    #[test]
    fn live_endpoint_ambiguity_keeps_its_conflict_kind() {
        let detail = "network endpoint ambiguity validation failed: network policies 'nemoclaw-inference-qwen-example' endpoint[0] (nc-0123456789abcdef-model-0123456789abcdef.agents.svc.cluster.local:18888/v1/**) and '_provider_qwen_example' endpoint[0] (nc-0123456789abcdef-model-0123456789abcdef.agents.svc.cluster.local:18888/v1/**) overlap on port(s) 18888 with conflicting metadata: allowed_ips=[] vs [\"10.96.189.228/32\"]";
        let error = remote_rejection(
            RejectableOperation::CreateSandbox,
            &tonic::Status::failed_precondition(detail),
        );
        assert!(
            error
                .to_string()
                .contains("conflicting metadata: allowed_ips=[]")
        );
        assert!(error.to_string().contains("CreateSandbox"));
    }

    #[test]
    fn definitive_rejections_keep_bounded_gateway_text_and_other_statuses_stay_fixed() {
        for operation in [
            RejectableOperation::CreateWorkspace,
            RejectableOperation::CreateSandbox,
            RejectableOperation::DeleteProvider,
            RejectableOperation::DeleteProviderProfile,
            RejectableOperation::DeleteWorkspace,
        ] {
            for code in [
                tonic::Code::FailedPrecondition,
                tonic::Code::InvalidArgument,
                tonic::Code::AlreadyExists,
                tonic::Code::OutOfRange,
                tonic::Code::ResourceExhausted,
            ] {
                let status = tonic::Status::new(
                    code,
                    format!("validation failed\n{}", "detail ".repeat(300)),
                );
                let error = remote_rejection(operation, &status);
                let ObservationError::Rejected { detail, .. } = error else {
                    panic!("missing operation rejection");
                };
                assert!(detail.len() <= 1024);
                assert!(detail.bytes().all(|byte| (b' '..=b'~').contains(&byte)));
            }
        }
        for code in [
            tonic::Code::Unknown,
            tonic::Code::Internal,
            tonic::Code::Unauthenticated,
            tonic::Code::PermissionDenied,
            tonic::Code::Unavailable,
            tonic::Code::DeadlineExceeded,
            tonic::Code::Cancelled,
            tonic::Code::NotFound,
        ] {
            let status = tonic::Status::new(code, "credential-sentinel");
            assert_eq!(
                remote_rejection(RejectableOperation::CreateSandbox, &status),
                remote_error(&status)
            );
            assert!(
                !remote_rejection(RejectableOperation::CreateSandbox, &status)
                    .to_string()
                    .contains("credential-sentinel")
            );
        }
    }

    struct Paths(&'static str);
    impl Secrets for Paths {
        fn resolve(&self, _: &str) -> Result<String, ObservationError> {
            Ok(self.0.into())
        }
    }

    #[test]
    fn an_unreadable_tls_file_names_its_reference_without_its_path() {
        let missing = "/nonexistent/sentinel-path.pem";
        let connection = Connection {
            endpoint: "https://gateway.example:8080".into(),
            tls: Some(TlsFiles {
                ca_env: "CA".into(),
                identity: None,
            }),
            ..Default::default()
        };
        let error = client(&connection, &Paths(missing)).err().unwrap();
        assert_eq!(
            error.to_string(),
            "cannot read the CA file that tls.ca names"
        );
    }

    #[tokio::test]
    async fn an_uppercase_http_scheme_still_refuses_credentials_and_tls() {
        let with_token = Connection {
            endpoint: "HTTP://127.0.0.1:8080".into(),
            credential_env: Some("TOKEN".into()),
            ..Default::default()
        };
        assert_eq!(
            client(&with_token, &Paths("secret-sentinel")).err(),
            Some(ObservationError::Authentication),
        );
        let with_tls = Connection {
            endpoint: "HTTP://127.0.0.1:8080".into(),
            tls: Some(TlsFiles {
                ca_env: "CA".into(),
                identity: None,
            }),
            ..Default::default()
        };
        assert_eq!(
            client(&with_tls, &Paths("/nonexistent/sentinel-path.pem")).err(),
            Some(ObservationError::Authentication),
        );
    }

    #[tokio::test]
    async fn an_uppercase_https_scheme_applies_the_configured_tls_files() {
        let connection = Connection {
            endpoint: "HTTPS://gateway.example:8443".into(),
            tls: Some(TlsFiles {
                ca_env: "CA".into(),
                identity: None,
            }),
            ..Default::default()
        };
        let error = client(&connection, &Paths("/nonexistent/sentinel-path.pem"))
            .err()
            .unwrap();
        assert_eq!(
            error.to_string(),
            "cannot read the CA file that tls.ca names"
        );
        assert!(
            client(
                &Connection {
                    endpoint: "HTTPS://gateway.example:8443".into(),
                    ..Default::default()
                },
                &Paths("unused"),
            )
            .is_ok()
        );
    }

    #[test]
    fn authentication_keeps_the_bearer_sensitive_and_requests_bounded() {
        let mut interceptor = authentication(Some("secret-sentinel")).unwrap();
        let request = interceptor.call(request(())).unwrap();
        let bearer = request.metadata().get("authorization").unwrap();
        assert_eq!(bearer, "Bearer secret-sentinel");
        assert!(bearer.is_sensitive());
        assert!(!format!("{request:?}").contains("secret-sentinel"));
        assert!(request.metadata().contains_key("grpc-timeout"));
        assert!(
            authentication(None)
                .unwrap()
                .call(Request::new(()))
                .unwrap()
                .metadata()
                .get("authorization")
                .is_none()
        );
        assert!(matches!(
            authentication(Some("invalid\nsecret-sentinel")),
            Err(ObservationError::Authentication)
        ));
    }
}
