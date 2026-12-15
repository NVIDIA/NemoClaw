// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Exporting a deployment as an OpenTofu project in HCL. The project is the
//! one an HCL export of a file writes, with the deployment's ownership
//! generations, so the resource addresses and identities it declares are the
//! ones the OpenTofu state binds. The state is copied into the project. The
//! state directory is not changed, so an export that stops partway leaves
//! nothing to recover: export again to a new or empty directory.

use super::{Deployment, export};
use crate::{
    CancellationToken, Error, compile,
    project::{self, Project, ProjectError},
};
use std::{
    fs,
    io::{ErrorKind, Write},
    path::Path,
};

/// The OpenTofu state.
const STATE: &str = "terraform.tfstate";

const REFUSALS: export::Refusals = export::Refusals {
    unsettled: "replacement cleanup is unfinished; apply again before handing the deployment over",
    incomplete: "handing the deployment over requires every resource binding its saved configuration declares; no project written",
    unestablished: "handing the deployment over requires established resource identity; no project written",
    differs: "resource state differs from the saved configuration; no project written",
};

impl Deployment {
    /// Write the deployment as an OpenTofu project in HCL in `output`, which
    /// must be new or empty. The project is written from the saved
    /// configuration and ownership generations, and the deployment's OpenTofu
    /// state is copied to its `terraform.tfstate` under the same resource
    /// addresses. The state directory is left as it is.
    ///
    /// Refused while an apply or a destroy is unfinished, after a destroy,
    /// and when the state's bindings don't match the saved configuration.
    pub async fn hand_over(
        &self,
        output: &Path,
        cancel: &CancellationToken,
    ) -> Result<Project, ProjectError> {
        let (bundle, store) = self.open()?;
        let record = store.load()?.ok_or(Error::Conflict(
            "no saved deployment configuration; apply a configuration before handing it over",
        ))?;
        if record.pending() {
            return Err(Error::Conflict(
                "cannot hand over while apply is unfinished; run apply again with the same configuration and state directory",
            )
            .into());
        }
        if record.destroying() {
            return Err(Error::Conflict(
                "cannot hand over while destroy is unfinished; run destroy again with the same state directory",
            )
            .into());
        }
        if record.destroyed() {
            return Err(Error::Conflict(
                "cannot hand over a destroyed deployment; apply its configuration again using the same state directory before handing it over",
            )
            .into());
        }
        project::writable(&record.document, output)?;
        let bindings = self
            .state_bindings(
                &bundle,
                &store,
                &record.document,
                &record.generations,
                cancel,
            )
            .await?;
        let compiled = compile::deployment_graph(
            &record.document,
            &record.generations,
            &bundle.manifest.version,
        )?;
        let targets: Vec<_> = compiled
            .objects
            .into_iter()
            .chain(compiled.runtime)
            .collect();
        export::bindings_match(&targets, &bindings, &REFUSALS)?;
        let written = project::write_project(
            &bundle,
            &record.document,
            &record.generations,
            project::Origin::HandedOver {
                state: &store.directory,
            },
            output,
            cancel,
        )
        .await?;
        copy_state(&store.directory, output)?;
        Ok(written)
    }
}

/// Copy the OpenTofu state from `state` to `project`, opaque and readable
/// only by its owner. Anything already in its place in the project may be
/// another state, so it stays as it is.
fn copy_state(state: &Path, project: &Path) -> Result<(), ProjectError> {
    let source = state.join(STATE);
    let bytes = fs::read(&source).map_err(|error| ProjectError::Io {
        path: source,
        error,
    })?;
    let target = project.join(STATE);
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    match options
        .open(&target)
        .and_then(|mut file| file.write_all(&bytes))
    {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::AlreadyExists => {
            Err(ProjectError::NotEmpty(project.into()))
        }
        Err(error) => Err(ProjectError::Io {
            path: target,
            error,
        }),
    }
}

#[cfg(test)]
mod tests {
    use crate::{
        CancellationToken, Deployment, compile,
        config::Document,
        state::{Record, Store},
    };
    use std::fs;

    const STATE: &str = r#"{"version":4,"serial":7}"#;

    fn document() -> Document {
        Document::parse(include_bytes!("../../tests/fixtures/config/local.yaml").as_slice())
            .unwrap()
    }

    /// Without a deployment, while an apply or a destroy is unfinished, and
    /// after a destroy, the handover refuses before it reads OpenTofu state,
    /// and writes and moves nothing.
    #[tokio::test]
    async fn a_handover_refuses_unfinished_operations_and_changes_nothing() {
        let bundle = super::super::tests::guard_bundle();
        let document = document();
        for (flags, refusal) in [
            (None, "apply a configuration before handing it over"),
            (Some((true, false, false)), "apply is unfinished"),
            (Some((false, true, false)), "destroy is unfinished"),
            (Some((false, false, true)), "destroyed deployment"),
        ] {
            let state = tempfile::tempdir().unwrap();
            if let Some((pending, destroying, destroyed)) = flags {
                let mut record = Record::new(document.clone()).unwrap();
                if pending {
                    let target = compile::targets(&document, &record.generations)
                        .unwrap()
                        .remove(0);
                    record.begin_apply(&document, [(target.address, target.values)].into());
                }
                if destroying {
                    record.begin_destroy();
                }
                if destroyed {
                    record.finish_destroy();
                }
                Store::open(state.path()).unwrap().save(&record).unwrap();
            }
            fs::write(state.path().join("terraform.tfstate"), STATE).unwrap();
            let intent = fs::read(state.path().join("intent.json")).ok();
            let scratch = tempfile::tempdir().unwrap();
            let output = scratch.path().join("project");
            let message = Deployment::new(state.path(), bundle.path())
                .hand_over(&output, &CancellationToken::new())
                .await
                .map(|_| String::new())
                .unwrap_or_else(|error| error.to_string());
            assert!(message.contains(refusal), "{flags:?}: {message:?}");
            assert!(!output.exists(), "{flags:?}: wrote a project");
            assert_eq!(
                fs::read(state.path().join("intent.json")).ok(),
                intent,
                "{flags:?}: changed the saved intent"
            );
            assert_eq!(
                fs::read_to_string(state.path().join("terraform.tfstate")).unwrap(),
                STATE,
                "{flags:?}: moved the state"
            );
        }
    }

    /// Copying the state never replaces what the project already has in its
    /// place, which may be another state: the copy is refused, asks for a new
    /// or empty directory, and both sides stay as they were.
    #[test]
    fn copying_the_state_never_replaces_anything_in_the_project() {
        let other = r#"{"version":4,"serial":8,"lineage":"another"}"#;
        for destination in ["empty file", "directory", "other state"] {
            let state = tempfile::tempdir().unwrap();
            let project = tempfile::tempdir().unwrap();
            fs::write(state.path().join("terraform.tfstate"), STATE).unwrap();
            let target = project.path().join("terraform.tfstate");
            match destination {
                "empty file" => fs::write(&target, "").unwrap(),
                "directory" => fs::create_dir(&target).unwrap(),
                _ => fs::write(&target, other).unwrap(),
            }
            let message = super::copy_state(state.path(), project.path())
                .err()
                .map(|error| error.to_string())
                .unwrap_or_default();
            assert!(
                message.contains("new or empty directory"),
                "{destination}: {message:?}"
            );
            assert_eq!(
                fs::read_to_string(state.path().join("terraform.tfstate")).unwrap(),
                STATE,
                "{destination}: changed the deployment's state"
            );
            match destination {
                "empty file" => assert_eq!(fs::read_to_string(&target).unwrap(), ""),
                "directory" => assert!(target.is_dir()),
                _ => assert_eq!(fs::read_to_string(&target).unwrap(), other),
            }
        }
    }

    /// An export that stopped while it wrote the project leaves the state
    /// directory as it was. A retry into the partly written directory asks for
    /// a new or empty directory and changes nothing.
    #[tokio::test]
    async fn a_retry_into_a_partly_written_project_asks_for_a_new_directory() {
        let bundle = super::super::tests::guard_bundle();
        let state = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        Store::open(state.path())
            .unwrap()
            .save(&Record::new(document()).unwrap())
            .unwrap();
        fs::write(state.path().join("terraform.tfstate"), STATE).unwrap();
        fs::write(project.path().join("versions.tf"), "# partly written").unwrap();
        let intent = fs::read(state.path().join("intent.json")).unwrap();
        let message = Deployment::new(state.path(), bundle.path())
            .hand_over(project.path(), &CancellationToken::new())
            .await
            .map(|_| String::new())
            .unwrap_or_else(|error| error.to_string());
        assert!(message.contains("new or empty directory"), "{message:?}");
        assert_eq!(fs::read(state.path().join("intent.json")).unwrap(), intent);
        assert_eq!(
            fs::read_to_string(state.path().join("terraform.tfstate")).unwrap(),
            STATE
        );
    }
}
