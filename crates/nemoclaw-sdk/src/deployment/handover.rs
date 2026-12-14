// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Handing a deployment over to an OpenTofu project in HCL, once. The project
//! is the one an HCL export of a file writes, with the deployment's ownership
//! generations, so the resource addresses and identities it declares are the
//! ones the OpenTofu state binds. The state is copied into the project, and
//! recording the project in the intent record is the commit point: from then
//! on every operation refuses this state directory, which keeps its copy
//! until the user deletes it. Nothing is deleted, so a handover that stops
//! before the commit point leaves the deployment with NemoClaw.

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
    /// Hand the deployment over, once, to a new OpenTofu project in HCL in
    /// `output`, which must be new or empty. The project is written from the
    /// saved configuration and ownership generations, and the deployment's
    /// OpenTofu state is copied to its `terraform.tfstate` under the same
    /// resource addresses. Every operation then refuses this state directory
    /// and names the project; the directory keeps its copy of the state.
    ///
    /// Refused while an apply or a destroy is unfinished, after a destroy,
    /// after a handover, and when the state's bindings don't match the saved
    /// configuration. A handover that stops before it records the project
    /// leaves the deployment with NemoClaw, to hand over again to a new or
    /// empty directory.
    pub async fn hand_over(
        &self,
        output: &Path,
        cancel: &CancellationToken,
    ) -> Result<Project, ProjectError> {
        let (bundle, store) = self.open()?;
        let project = std::path::absolute(output).map_err(|error| ProjectError::Io {
            path: output.into(),
            error,
        })?;
        let mut record = store.load()?.ok_or(Error::Conflict(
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
        // Before the project is recorded, NemoClaw still manages the
        // deployment, so a partly written project from an earlier attempt
        // calls for a new directory, not a retry into this one.
        project::writable(&record.document, &project).map_err(|error| match error {
            ProjectError::NotEmpty(path) => ProjectError::HandoverNotEmpty(path),
            error => error,
        })?;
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
            &project,
            cancel,
        )
        .await?;
        copy_state(&store.directory, &project)?;
        // The commit point: from here on, the project owns the deployment.
        record.hand_over(&project);
        store.save(&record)?;
        Ok(written)
    }
}

/// Copy the OpenTofu state from `state` to `project`, opaque. Anything
/// already in its place in the project may be another state, so it stays as
/// it is, and the deployment stays with NemoClaw.
fn copy_state(state: &Path, project: &Path) -> Result<(), ProjectError> {
    let source = state.join(STATE);
    let bytes = fs::read(&source).map_err(|error| ProjectError::Io {
        path: source,
        error,
    })?;
    let target = project.join(STATE);
    match publish(&target, &bytes) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::AlreadyExists => {
            Err(ProjectError::HandoverNotEmpty(project.into()))
        }
        Err(error) => Err(ProjectError::Io {
            path: target,
            error,
        }),
    }
}

/// Create `target` with `bytes` in one step, readable only by its owner.
/// Anything already there stays as it is, and is an `AlreadyExists` error.
fn publish(target: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let directory = target.parent().unwrap_or(Path::new("."));
    let mut file = tempfile::NamedTempFile::new_in(directory)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.as_file()
            .set_permissions(fs::Permissions::from_mode(0o600))?;
    }
    file.write_all(bytes)?;
    file.as_file().sync_all()?;
    match file.persist_noclobber(target) {
        Ok(_) => {}
        // Platforms report an existing target differently.
        Err(_) if fs::symlink_metadata(target).is_ok() => {
            return Err(ErrorKind::AlreadyExists.into());
        }
        Err(error) => return Err(error.error),
    }
    #[cfg(unix)]
    fs::File::open(directory)?.sync_all()?;
    Ok(())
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
    /// place, which may be another state: the copy is refused, says NemoClaw
    /// still manages the deployment, and both sides stay as they were.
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
                message.contains("NemoClaw still manages the deployment"),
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

    /// A handover that stopped while it wrote the project, before it
    /// recorded the project, leaves the deployment with NemoClaw. A retry
    /// into the partly written directory says so and asks for a new or empty
    /// directory, without naming another command, and changes nothing.
    #[tokio::test]
    async fn a_retry_into_a_partly_written_project_says_nemoclaw_still_manages_the_deployment() {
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
        assert!(
            message.contains("NemoClaw still manages the deployment")
                && message.contains("new or empty directory"),
            "{message:?}"
        );
        assert!(!message.contains("nemoclaw export"), "{message:?}");
        assert_eq!(fs::read(state.path().join("intent.json")).unwrap(), intent);
        assert_eq!(
            fs::read_to_string(state.path().join("terraform.tfstate")).unwrap(),
            STATE
        );
    }

    /// A deployment has one owner, so a handed-over deployment refuses
    /// another handover, to a second project or to the same one: the refusal
    /// names the project, and nothing is written or copied.
    #[tokio::test]
    async fn a_handed_over_deployment_refuses_another_handover() {
        let bundle = super::super::tests::guard_bundle();
        let state = tempfile::tempdir().unwrap();
        let first = tempfile::tempdir().unwrap();
        let mut record = Record::new(document()).unwrap();
        record.hand_over(first.path());
        Store::open(state.path()).unwrap().save(&record).unwrap();
        fs::write(state.path().join("terraform.tfstate"), STATE).unwrap();
        let scratch = tempfile::tempdir().unwrap();
        let second = scratch.path().join("second");
        for output in [second.as_path(), first.path()] {
            let message = Deployment::new(state.path(), bundle.path())
                .hand_over(output, &CancellationToken::new())
                .await
                .map(|_| String::new())
                .unwrap_or_else(|error| error.to_string());
            assert!(
                message.contains("handed over")
                    && message.contains(&first.path().display().to_string()),
                "{}: {message:?}",
                output.display()
            );
        }
        assert!(!second.exists(), "wrote a second project");
        assert!(
            !first.path().join("terraform.tfstate").exists(),
            "copied the state again"
        );
        assert_eq!(
            fs::read_to_string(state.path().join("terraform.tfstate")).unwrap(),
            STATE,
            "changed the state directory's state"
        );
    }

    /// Every operation reads the state directory's record, so each refuses a
    /// handed-over directory, which keeps its copy of the state, names the
    /// project, and changes nothing.
    #[tokio::test]
    async fn operations_refuse_a_handed_over_state_directory_and_name_the_project() {
        let bundle = super::super::tests::guard_bundle();
        let state = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        let mut record = Record::new(document()).unwrap();
        record.hand_over(project.path());
        Store::open(state.path()).unwrap().save(&record).unwrap();
        fs::write(state.path().join("terraform.tfstate"), STATE).unwrap();
        let intent = fs::read(state.path().join("intent.json")).unwrap();
        let deployment = Deployment::new(state.path(), bundle.path());
        let cancel = CancellationToken::new();
        let refusals = [
            ("plan", deployment.plan(&document(), &cancel).await.err()),
            ("apply", deployment.apply(&document(), &cancel).await.err()),
            (
                "plan --destroy",
                deployment.plan_destroy(&cancel).await.err(),
            ),
            ("destroy", deployment.destroy(&cancel).await.err()),
            ("export", deployment.export(&cancel).await.err()),
        ];
        // The SDK runs the bundled OpenShell CLI only on Unix clients.
        #[cfg(unix)]
        let refusals = refusals
            .into_iter()
            .chain([("openshell", deployment.openshell(&[]).err())]);
        let named = project.path().display().to_string();
        for (operation, refusal) in refusals {
            let message = refusal.map(|error| error.to_string()).unwrap_or_default();
            assert!(
                message.contains("handed over") && message.contains(&named),
                "{operation} doesn't refuse the handed-over directory: {message:?}"
            );
        }
        assert_eq!(fs::read(state.path().join("intent.json")).unwrap(), intent);
        assert_eq!(
            fs::read_to_string(state.path().join("terraform.tfstate")).unwrap(),
            STATE
        );
    }
}
