// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use crate::{Backend, Mutation, Row, docker::Connections, services::BackendRegistry};
use async_trait::async_trait;
use nemoclaw_sdk::ObservationError;

#[derive(Default)]
pub(crate) struct ConfiguredBackend(Connections);
impl ConfiguredBackend {
    #[cfg(test)]
    pub(crate) fn fixed(connections: Connections) -> Self {
        Self(connections)
    }
    pub(crate) fn connections(&self) -> &Connections {
        &self.0
    }
    /// The backend for a resource kind; every kind this provider serves has one.
    fn resolve(&self, kind: &str, row: &Row) -> Result<Box<dyn Backend>, ObservationError> {
        BackendRegistry::new(&self.0)
            .resolve(kind, row)?
            .ok_or(ObservationError::Query)
    }
}
#[async_trait]
impl Backend for ConfiguredBackend {
    async fn plan(
        &self,
        kind: &str,
        desired: &Row,
        prior: Option<&Row>,
    ) -> Result<(), nemoclaw_sdk::Error> {
        self.resolve(kind, desired)?
            .plan(kind, desired, prior)
            .await
    }

    async fn read(
        &self,
        kind: &str,
        prior: &Row,
        removing: bool,
    ) -> Result<Option<Row>, ObservationError> {
        self.resolve(kind, prior)?.read(kind, prior, removing).await
    }
    async fn ensure(&self, kind: &str, desired: &Row) -> Mutation {
        // Image and model downloads during a mutation report progress to the SDK.
        crate::download::with_provider_download_progress(
            crate::download::resource_label(kind, desired),
            async {
                match self.resolve(kind, desired) {
                    Ok(backend) => backend.ensure(kind, desired).await,
                    Err(error) => Mutation::failed(error),
                }
            },
        )
        .await
    }
    async fn remove(
        &self,
        kind: &str,
        prior: &Row,
        destroying: bool,
    ) -> Result<(), ObservationError> {
        self.resolve(kind, prior)?
            .remove(kind, prior, destroying)
            .await
    }
}
