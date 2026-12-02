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
    state::atomic_write,
};
use std::{fs, io::ErrorKind, path::Path};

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
        project::writable(&record.document, &project)?;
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

/// Move the OpenTofu state from `state` to `project`, unless the project
/// already has state, which may be newer, and remove the old state and its
/// backup, so that the state directory keeps no copy for OpenTofu to use.
/// The backup goes first: a stop before the state goes leaves the handover
/// unfinished, so it runs again.
fn move_state(state: &Path, project: &Path) -> Result<(), ProjectError> {
    let io = |path: &Path| {
        let path = path.to_path_buf();
        move |error| ProjectError::Io { path, error }
    };
    let source = state.join(STATE);
    match fs::read(&source) {
        Ok(bytes) => {
            let target = project.join(STATE);
            if !target.try_exists().map_err(io(&target))? {
                atomic_write(&target, &bytes).map_err(|error| ProjectError::Sdk(error.into()))?;
            }
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(io(&source)(error)),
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

    /// The project's state may already have moved on, so finishing a
    /// handover never replaces it.
    #[tokio::test]
    async fn finishing_a_handover_keeps_the_projects_state() {
        let bundle = super::super::tests::guard_bundle();
        let state = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        let mut record = Record::new(document()).unwrap();
        record.hand_over(project.path());
        Store::open(state.path()).unwrap().save(&record).unwrap();
        fs::write(state.path().join("terraform.tfstate"), STATE).unwrap();
        let newer = r#"{"version":4,"serial":8}"#;
        fs::write(project.path().join("terraform.tfstate"), newer).unwrap();
        Deployment::new(state.path(), bundle.path())
            .hand_over(project.path(), &CancellationToken::new())
            .await
            .unwrap();
        assert_eq!(
            fs::read_to_string(project.path().join("terraform.tfstate")).unwrap(),
            newer
        );
        assert!(!state.path().join("terraform.tfstate").exists());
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
        #[cfg_attr(not(unix), allow(unused_mut))]
        let mut refusals = vec![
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
        refusals.push(("openshell", deployment.openshell(&[]).err()));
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
