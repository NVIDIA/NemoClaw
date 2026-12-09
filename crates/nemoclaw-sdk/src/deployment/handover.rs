// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Handing a deployment over to an OpenTofu project in HCL, once. The project
//! is the one `nemoclaw compile` writes, with the deployment's ownership
//! generations, so the resource addresses and identities it declares are the
//! ones the OpenTofu state binds. Recording the project in the intent record
//! is the commit point: from then on every operation refuses this state
//! directory, and the state moves to the project. A handover that stops in
//! between finishes when it runs again with the same project.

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

/// The OpenTofu state, and the backup of its previous version that OpenTofu
/// keeps beside it.
const STATE: &str = "terraform.tfstate";
const BACKUP: &str = "terraform.tfstate.backup";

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
    /// OpenTofu state moves to its `terraform.tfstate` under the same resource
    /// addresses. Every operation then refuses this state directory and names
    /// the project.
    ///
    /// Refused while an apply or a destroy is unfinished, after a destroy,
    /// and when the state's bindings don't match the saved configuration.
    /// Running it again with the same `output` finishes a handover that
    /// stopped before the state moved; the returned project then has no
    /// files, because they were written before.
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
        let mut record = store.read()?.ok_or(Error::Conflict(
            "no saved deployment configuration; apply a configuration before handing it over",
        ))?;
        if let Some(owner) = record.handed_over() {
            if owner != project {
                return Err(store.handed_over_to(owner)?.into());
            }
            move_state(&store.directory, &project)?;
            return Ok(Project::default());
        }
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
        // The commit point: from here on, the project owns the deployment.
        record.hand_over(&project);
        store.save(&record)?;
        move_state(&store.directory, &project)?;
        Ok(written)
    }
}

/// Move the OpenTofu state from `state` to `project`. The state stays
/// opaque: it is published to the project without replacing anything there,
/// and the state directory's copy and its backup are deleted only once the
/// project's `terraform.tfstate` is a regular file with the same bytes. Any
/// other file there may be the only other copy of some state, so both sides
/// stay as they are and the handover stops. The backup goes first: a stop
/// before the state goes leaves the handover unfinished, so it runs again.
fn move_state(state: &Path, project: &Path) -> Result<(), ProjectError> {
    let io = |path: &Path| {
        let path = path.to_path_buf();
        move |error| ProjectError::Io { path, error }
    };
    let source = state.join(STATE);
    let bytes = match fs::read(&source) {
        Ok(bytes) => bytes,
        // The state moved before.
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(io(&source)(error)),
    };
    let target = project.join(STATE);
    publish(&target, &bytes).map_err(io(&target))?;
    if !holds(&target, &bytes).map_err(io(&target))? {
        return Err(ProjectError::StateConflict {
            project: target,
            state: source,
        });
    }
    for name in [BACKUP, STATE] {
        let path = state.join(name);
        match fs::remove_file(&path) {
            Err(error) if error.kind() != ErrorKind::NotFound => return Err(io(&path)(error)),
            _ => {}
        }
    }
    Ok(())
}

/// Create `target` with `bytes` in one step, readable only by its owner,
/// unless something is already there, which stays as it is.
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
        // Platforms report an existing target differently; compare it instead.
        Err(_) if fs::symlink_metadata(target).is_ok() => return Ok(()),
        Err(error) => return Err(error.error),
    }
    #[cfg(unix)]
    fs::File::open(directory)?.sync_all()?;
    Ok(())
}

/// Whether `target` is a regular file that holds exactly `bytes`.
fn holds(target: &Path, bytes: &[u8]) -> std::io::Result<bool> {
    if !fs::symlink_metadata(target)?.is_file() {
        return Ok(false);
    }
    Ok(fs::read(target)? == bytes)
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

    /// A handover that stopped after it named the project finishes when it
    /// runs again with that project: the state and its backup leave the old
    /// directory, which then refuses as handed over.
    #[tokio::test]
    async fn handing_over_again_finishes_moving_the_state() {
        let bundle = super::super::tests::guard_bundle();
        let state = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        let mut record = Record::new(document()).unwrap();
        record.hand_over(project.path());
        Store::open(state.path()).unwrap().save(&record).unwrap();
        fs::write(state.path().join("terraform.tfstate"), STATE).unwrap();
        fs::write(state.path().join("terraform.tfstate.backup"), "{}").unwrap();
        let deployment = Deployment::new(state.path(), bundle.path());
        let cancel = CancellationToken::new();
        deployment.hand_over(project.path(), &cancel).await.unwrap();
        assert_eq!(
            fs::read_to_string(project.path().join("terraform.tfstate")).unwrap(),
            STATE,
            "the project holds the deployment's state"
        );
        for name in ["terraform.tfstate", "terraform.tfstate.backup"] {
            assert!(
                !state.path().join(name).exists(),
                "{name} stayed in the old directory"
            );
        }
        let message = deployment
            .export(&cancel)
            .await
            .err()
            .map(|error| error.to_string())
            .unwrap_or_default();
        assert!(message.contains("handed over"), "{message:?}");
    }

    /// Finishing a handover deletes the state directory's state and backup
    /// only when the project's `terraform.tfstate` is a regular file with the
    /// same bytes. Any other file there may hold the only other copy, so the
    /// retry fails, keeps both sides as they were, and names the project.
    #[tokio::test]
    async fn finishing_a_handover_keeps_both_states_unless_the_project_holds_the_same_bytes() {
        let bundle = super::super::tests::guard_bundle();
        let other = r#"{"version":4,"serial":8,"lineage":"another"}"#;
        for destination in ["empty file", "directory", "other state"] {
            let state = tempfile::tempdir().unwrap();
            let project = tempfile::tempdir().unwrap();
            let mut record = Record::new(document()).unwrap();
            record.hand_over(project.path());
            Store::open(state.path()).unwrap().save(&record).unwrap();
            fs::write(state.path().join("terraform.tfstate"), STATE).unwrap();
            fs::write(state.path().join("terraform.tfstate.backup"), "{}").unwrap();
            let target = project.path().join("terraform.tfstate");
            match destination {
                "empty file" => fs::write(&target, "").unwrap(),
                "directory" => fs::create_dir(&target).unwrap(),
                _ => fs::write(&target, other).unwrap(),
            }
            let message = Deployment::new(state.path(), bundle.path())
                .hand_over(project.path(), &CancellationToken::new())
                .await
                .map(|_| String::new())
                .unwrap_or_else(|error| error.to_string());
            assert!(
                message.contains(&project.path().display().to_string()),
                "{destination}: {message:?}"
            );
            assert_eq!(
                fs::read_to_string(state.path().join("terraform.tfstate")).ok(),
                Some(STATE.into()),
                "{destination}: the state directory lost its state"
            );
            assert_eq!(
                fs::read_to_string(state.path().join("terraform.tfstate.backup")).ok(),
                Some("{}".into()),
                "{destination}: the state directory lost its backup"
            );
            match destination {
                "empty file" => assert_eq!(fs::read_to_string(&target).unwrap(), ""),
                "directory" => assert!(target.is_dir()),
                _ => assert_eq!(fs::read_to_string(&target).unwrap(), other),
            }
        }
    }

    /// A retry after the state reached the project, but before the state
    /// directory's copies were deleted, finishes the handover.
    #[tokio::test]
    async fn finishing_a_handover_with_the_same_state_in_the_project_completes_it() {
        let bundle = super::super::tests::guard_bundle();
        let state = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        let mut record = Record::new(document()).unwrap();
        record.hand_over(project.path());
        Store::open(state.path()).unwrap().save(&record).unwrap();
        fs::write(state.path().join("terraform.tfstate"), STATE).unwrap();
        fs::write(state.path().join("terraform.tfstate.backup"), "{}").unwrap();
        fs::write(project.path().join("terraform.tfstate"), STATE).unwrap();
        Deployment::new(state.path(), bundle.path())
            .hand_over(project.path(), &CancellationToken::new())
            .await
            .unwrap();
        assert_eq!(
            fs::read_to_string(project.path().join("terraform.tfstate")).unwrap(),
            STATE
        );
        for name in ["terraform.tfstate", "terraform.tfstate.backup"] {
            assert!(
                !state.path().join(name).exists(),
                "{name} stayed in the old directory"
            );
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
        assert!(!message.contains("nemoclaw compile"), "{message:?}");
        assert_eq!(fs::read(state.path().join("intent.json")).unwrap(), intent);
        assert_eq!(
            fs::read_to_string(state.path().join("terraform.tfstate")).unwrap(),
            STATE
        );
    }

    /// A deployment has one owner, so a handed-over deployment refuses a
    /// second project, names the first, and, while the state hasn't moved
    /// there, says the handover is unfinished.
    #[tokio::test]
    async fn a_handed_over_deployment_refuses_another_project() {
        let bundle = super::super::tests::guard_bundle();
        let state = tempfile::tempdir().unwrap();
        let first = tempfile::tempdir().unwrap();
        let mut record = Record::new(document()).unwrap();
        record.hand_over(first.path());
        Store::open(state.path()).unwrap().save(&record).unwrap();
        fs::write(state.path().join("terraform.tfstate"), STATE).unwrap();
        let scratch = tempfile::tempdir().unwrap();
        let second = scratch.path().join("second");
        let message = Deployment::new(state.path(), bundle.path())
            .hand_over(&second, &CancellationToken::new())
            .await
            .map(|_| String::new())
            .unwrap_or_else(|error| error.to_string());
        assert!(
            message.contains(&first.path().display().to_string()),
            "{message:?}"
        );
        assert!(message.contains("unfinished"), "{message:?}");
        assert!(!second.exists(), "wrote a second project");
        assert_eq!(
            fs::read_to_string(state.path().join("terraform.tfstate")).unwrap(),
            STATE,
            "moved the state to a second project"
        );
    }

    /// Every operation reads the state directory's record, so each refuses a
    /// handed-over directory, names the project, and changes nothing.
    #[tokio::test]
    async fn operations_refuse_a_handed_over_state_directory_and_name_the_project() {
        let bundle = super::super::tests::guard_bundle();
        let state = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        let mut record = Record::new(document()).unwrap();
        record.hand_over(project.path());
        Store::open(state.path()).unwrap().save(&record).unwrap();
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
    }

    /// A handover that stopped before the state moved leaves the state in
    /// the old directory, so the refusal says the handover is unfinished.
    #[tokio::test]
    async fn an_unfinished_handover_is_refused_with_its_project() {
        let bundle = super::super::tests::guard_bundle();
        let state = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        let mut record = Record::new(document()).unwrap();
        record.hand_over(project.path());
        Store::open(state.path()).unwrap().save(&record).unwrap();
        fs::write(state.path().join("terraform.tfstate"), r#"{"version":4}"#).unwrap();
        let deployment = Deployment::new(state.path(), bundle.path());
        let message = deployment
            .export(&CancellationToken::new())
            .await
            .map(|_| String::new())
            .unwrap_or_else(|error| error.to_string());
        assert!(
            message.contains("unfinished")
                && message.contains(&project.path().display().to_string()),
            "{message:?}"
        );
        assert_eq!(
            fs::read_to_string(state.path().join("terraform.tfstate")).unwrap(),
            r#"{"version":4}"#,
            "the refusal moves no state"
        );
    }
}
