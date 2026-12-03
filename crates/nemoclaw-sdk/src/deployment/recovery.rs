// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! The recovery snapshot that `spec.recovery` keeps with the deployment's
//! gateway: a Secret in a managed Kubernetes or OpenShift gateway's
//! namespace, or a file in a managed Docker gateway's data volume. Each apply
//! and destroy that ran OpenTofu replaces it, and a plan or apply in a state
//! directory without deployment state restores the directory from it.

use super::{Deployment, Progress};
use crate::{
    CancellationToken, Error, ObservationError,
    config::{Document, Gateway, ManagedKubernetes, ManagedTarget, Recovery},
    state::{
        Store,
        recovery::{LIMIT, MINIMUM_KEY_LENGTH, Snapshot},
    },
};
use k8s_openapi::{ByteString, api::core::v1::Secret};
use kube::api::{Api, ObjectMeta, PostParams};
use std::{collections::BTreeMap, future::Future, time::Duration};

/// The snapshot's file in a managed Docker gateway's data volume.
pub const DOCKER_FILE: &str = "nemoclaw-recovery.snapshot";
/// The data key that holds the snapshot in its Kubernetes Secret.
pub const SECRET_KEY: &str = "snapshot";
/// The most data a Kubernetes Secret holds.
const SECRET_LIMIT: usize = 1024 * 1024;
/// How long one read or write of the snapshot may take.
const TIMEOUT: Duration = Duration::from_secs(60);

/// Where a deployment keeps its snapshot.
enum Place {
    /// A Secret in the gateway's namespace, as `metadata` names and labels it.
    Kubernetes {
        secrets: Api<Secret>,
        metadata: Box<ObjectMeta>,
    },
    /// A file in the data volume of the managed gateway `gateway` on `engine`.
    Docker { engine: String, gateway: String },
}

/// The name of the Secret that keeps a Kubernetes deployment's snapshot.
pub fn secret_name(document: &Document) -> String {
    format!("{}-gateway-recovery", document.workspace())
}

impl Deployment {
    /// Restore a lost state directory before the operation reads it. With
    /// `spec.recovery`, a directory with neither an intent record nor an
    /// OpenTofu state takes the files of the deployment's snapshot; without
    /// a snapshot, the deployment is new. A snapshot that doesn't open with
    /// the recovery key for this deployment is refused, and so is a missing
    /// or short key, before anything changes.
    pub(super) async fn recover_state(
        &self,
        store: &Store,
        document: &Document,
    ) -> Result<(), Error> {
        let Some(recovery) = &document.spec.recovery else {
            return Ok(());
        };
        let key = self.recovery_key(recovery)?;
        let present = |name: &str| {
            store
                .directory
                .join(name)
                .try_exists()
                .map_err(|_| Error::State("cannot inspect the state directory"))
        };
        if store.backend().is_some() || present("intent.json")? || present("terraform.tfstate")? {
            return Ok(());
        }
        let Some(sealed) = self.place(document).await?.read(self).await? else {
            return Ok(());
        };
        Snapshot::open(&sealed, &key, &document.metadata.uid)?.write(&store.directory)?;
        (self.progress)(Progress::Warning {
            message: "the state directory held no deployment state; it was restored from the deployment's recovery snapshot".into(),
        });
        Ok(())
    }

    /// Replace the deployment's snapshot with the state directory's files
    /// after an operation ran OpenTofu, whether or not it succeeded. A failure
    /// is a warning, and a cancelled operation keeps the earlier snapshot: the
    /// next apply or destroy replaces it.
    pub(super) async fn keep_snapshot(
        &self,
        store: &Store,
        document: &Document,
        cancel: &CancellationToken,
    ) {
        let Some(recovery) = &document.spec.recovery else {
            return;
        };
        if cancel.is_cancelled() {
            return;
        }
        let kept = async {
            let key = self.recovery_key(recovery)?;
            let sealed = Snapshot::read(&store.directory)?.seal(&key, &document.metadata.uid)?;
            self.place(document).await?.write(self, sealed).await
        };
        if let Err(error) = kept.await {
            (self.progress)(Progress::Warning {
                message: format!(
                    "the deployment's recovery snapshot wasn't updated ({error}); the next apply or destroy updates it"
                ),
            });
        }
    }

    fn recovery_key(&self, recovery: &Recovery) -> Result<String, Error> {
        let key = self.secrets.resolve(&recovery.key.env)?;
        if key.len() < MINIMUM_KEY_LENGTH {
            return Err(Error::Conflict(
                "the recovery key must be at least 32 characters long",
            ));
        }
        Ok(key)
    }

    async fn place(&self, document: &Document) -> Result<Place, Error> {
        let gateway = format!("{}-gateway", document.workspace());
        match &document.spec.gateway {
            Gateway::Managed(managed) => match &managed.target {
                ManagedTarget::Docker(local) => Ok(Place::Docker {
                    engine: local.engine.clone(),
                    gateway,
                }),
                ManagedTarget::Kubernetes(target) | ManagedTarget::OpenShift(target) => {
                    Ok(Place::Kubernetes {
                        secrets: Api::namespaced(self.cluster(target).await?, &target.namespace),
                        metadata: Box::new(ObjectMeta {
                            name: Some(secret_name(document)),
                            namespace: Some(target.namespace.clone()),
                            labels: Some(BTreeMap::from([
                                ("app.kubernetes.io/managed-by".into(), "nemoclaw".into()),
                                (
                                    crate::kubernetes::cluster::OWNER_LABEL.into(),
                                    document.metadata.uid.clone(),
                                ),
                            ])),
                            ..ObjectMeta::default()
                        }),
                    })
                }
                ManagedTarget::Podman(_) => Err(UNSUPPORTED),
            },
            _ => Err(UNSUPPORTED),
        }
    }

    /// A client for the gateway's cluster, as its providers reach it: the
    /// kubeconfig and context the target names, or the pod's service account.
    async fn cluster(&self, target: &ManagedKubernetes) -> Result<kube::Client, Error> {
        Ok(match &target.kubeconfig {
            Some(reference) => {
                let cluster = crate::kubernetes::ClusterTarget {
                    kubeconfig: crate::kubernetes::kubeconfig_path(
                        &self.secrets.resolve(&reference.env)?,
                    )?,
                    context: target.context.clone().ok_or(ObservationError::Query)?,
                };
                bounded(crate::kubernetes::connect(&cluster)).await??
            }
            None => crate::kubernetes::connect_in_cluster()?,
        })
    }
}

const UNSUPPORTED: Error =
    Error::Conflict("recovery requires a managed Docker, Kubernetes, or OpenShift gateway");

impl Place {
    async fn read(&self, deployment: &Deployment) -> Result<Option<Vec<u8>>, Error> {
        match self {
            Self::Kubernetes { secrets, metadata } => {
                let name = metadata.name.as_deref().unwrap_or_default();
                let secret = bounded(secrets.get_opt(name)).await?.map_err(failure)?;
                // A Secret without the snapshot opens as an empty one, which
                // is refused like any other that wasn't sealed for this
                // deployment.
                Ok(secret.map(|secret| {
                    secret
                        .data
                        .and_then(|mut data| data.remove(SECRET_KEY))
                        .map(|bytes| bytes.0)
                        .unwrap_or_default()
                }))
            }
            Self::Docker { engine, gateway } => {
                bounded(deployment.engine_probe.read_gateway_file(
                    engine,
                    gateway,
                    DOCKER_FILE,
                    LIMIT,
                ))
                .await?
            }
        }
    }

    /// Keep `sealed`; nothing is kept while the deployment has nowhere to
    /// keep it, before its gateway's namespace or data volume exists or
    /// after destroy removed it.
    async fn write(&self, deployment: &Deployment, sealed: Vec<u8>) -> Result<(), Error> {
        match self {
            Self::Kubernetes { secrets, metadata } => {
                if sealed.len() > SECRET_LIMIT {
                    return Err(Error::Conflict(
                        "the recovery snapshot is larger than a Kubernetes Secret can hold",
                    ));
                }
                let name = metadata.name.as_deref().unwrap_or_default();
                let secret = Secret {
                    metadata: (**metadata).clone(),
                    type_: Some("Opaque".into()),
                    data: Some(BTreeMap::from([(SECRET_KEY.into(), ByteString(sealed))])),
                    ..Secret::default()
                };
                match bounded(secrets.create(&PostParams::default(), &secret)).await? {
                    Ok(_) => Ok(()),
                    Err(kube::Error::Api(status)) if status.code == 404 => Ok(()),
                    Err(kube::Error::Api(status)) if status.code == 409 => {
                        bounded(secrets.replace(name, &PostParams::default(), &secret))
                            .await?
                            .map(drop)
                            .map_err(failure)
                    }
                    Err(error) => Err(failure(error)),
                }
            }
            Self::Docker { engine, gateway } => bounded(
                deployment
                    .engine_probe
                    .write_gateway_file(engine, gateway, DOCKER_FILE, &sealed),
            )
            .await?
            .map(drop),
        }
    }
}

async fn bounded<T>(work: impl Future<Output = T>) -> Result<T, Error> {
    tokio::time::timeout(TIMEOUT, work)
        .await
        .map_err(|_| ObservationError::Transport.into())
}

fn failure(error: kube::Error) -> Error {
    match error {
        kube::Error::Api(status) => match status.code {
            401 => ObservationError::Authentication,
            403 => ObservationError::Permission,
            _ => ObservationError::Query,
        },
        _ => ObservationError::Transport,
    }
    .into()
}
