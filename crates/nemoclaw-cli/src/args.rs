// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use clap::{Parser, Subcommand, ValueEnum};
use std::path::PathBuf;

#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub(crate) enum OutputFormat {
    Text,
    Json,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, ValueEnum)]
pub(crate) enum ExportFormat {
    #[default]
    Yaml,
    Hcl,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, ValueEnum)]
pub(crate) enum ProgressMode {
    #[default]
    Auto,
    Plain,
    Off,
}

#[derive(Parser)]
#[command(
    name = "nemoclaw",
    // A bundle's CLI reports the bundle's version, which the build tool sets.
    version = option_env!("NEMOCLAW_BUNDLE_VERSION").unwrap_or(env!("CARGO_PKG_VERSION")),
    about = "Manage an agent deployment from desired state"
)]
pub(crate) struct Cli {
    /// Directory containing deployment state and durable identities.
    #[arg(long, global = true, default_value = ".nemoclaw")]
    pub(crate) state_dir: PathBuf,
    /// Verified runtime bundle (defaults to the installed bundle).
    #[arg(long = "bundle", global = true)]
    pub(crate) bundle_dir: Option<PathBuf>,
    /// Report operation timings on standard error.
    #[arg(long, short, global = true)]
    pub(crate) verbose: bool,
    /// Progress on stderr: automatic inline display, plain lines, or off.
    #[arg(long, global = true, value_enum, default_value = "auto")]
    pub(crate) progress: ProgressMode,
    #[command(subcommand)]
    pub(crate) command: Command,
}
#[derive(Subcommand)]
pub(crate) enum Command {
    /// Archive the last failed setup for manual review and sharing.
    Diagnostics {
        /// New tar file to create.
        #[arg(short, long, value_name = "FILE")]
        output: PathBuf,
    },
    /// Run the bundled OpenShell CLI against this deployment's gateway and workspace.
    #[command(name = "openshell", visible_alias = "osh")]
    OpenShell {
        /// Arguments passed unchanged to OpenShell, optionally after --.
        #[arg(value_name = "ARGS", num_args = 0.., allow_hyphen_values = true, trailing_var_arg = true)]
        args: Vec<std::ffi::OsString>,
    },
    /// Author deployment YAML, then preview and optionally apply it.
    Onboard {
        /// Complete YAML supported by guided authoring; omission uses built-in defaults.
        #[arg(value_name = "FILE")]
        file: Option<PathBuf>,
        /// Save to a new file, preserving the input template.
        #[arg(short, long, default_value = "deployment.yaml", value_name = "FILE")]
        output: PathBuf,
        /// Start Express on a qualifying DGX Spark or DGX Station, or fail with why the machine doesn't qualify.
        #[arg(long, conflicts_with_all = ["file", "no_express"])]
        express: bool,
        /// Don't read this machine for Express or offer it.
        #[arg(long, conflicts_with = "file")]
        no_express: bool,
        /// Save deployment YAML without running plan or apply.
        #[arg(long)]
        write_only: bool,
    },
    /// Preview configuration changes without changing runtime resources.
    #[command(after_help = "Examples:\n  nemoclaw plan spark.yaml\n  nemoclaw plan --destroy")]
    Plan {
        /// Output format (use json for scripts).
        #[arg(short, long, value_enum, default_value = "text", value_name = "FORMAT")]
        output: OutputFormat,
        /// Preview removal of owned workloads while retaining persistent data.
        #[arg(long, conflicts_with = "file")]
        destroy: bool,
        /// Desired-state YAML path, or - to read standard input.
        #[arg(value_name = "FILE", required_unless_present = "destroy")]
        file: Option<PathBuf>,
        /// Fail instead of prompting for missing credential values.
        #[arg(long)]
        non_interactive: bool,
        /// Let a new image replace sandboxes whose /sandbox/workspace and /sandbox/artifacts aren't on volumes the new sandboxes mount again, deleting their files and conversations or starting them without them.
        #[arg(long, conflicts_with = "destroy")]
        discard_sandbox_files: bool,
    },
    /// Apply a configuration read from a file or standard input.
    #[command(
        after_help = "Examples:\n  nemoclaw apply spark.yaml\n  cat spark.yaml | nemoclaw apply -"
    )]
    Apply {
        /// Output format (use json for scripts).
        #[arg(short, long, value_enum, default_value = "text", value_name = "FORMAT")]
        output: OutputFormat,
        /// Desired-state YAML path, or - to read standard input.
        #[arg(value_name = "FILE")]
        file: PathBuf,
        /// Fail instead of prompting for missing credential values.
        #[arg(long)]
        non_interactive: bool,
        /// Let a new image replace sandboxes whose /sandbox/workspace and /sandbox/artifacts aren't on volumes the new sandboxes mount again, deleting their files and conversations or starting them without them.
        #[arg(long)]
        discard_sandbox_files: bool,
    },
    /// Export observed configuration without secret values, or write OpenTofu projects in HCL with --format hcl.
    #[command(
        after_help = "Examples:\n  nemoclaw export --output spark.yaml\n  nemoclaw export\n  nemoclaw export --format hcl --output spark-tofu\n  nemoclaw export spark.yaml --format hcl --output spark-tofu"
    )]
    Export {
        /// With --format hcl, a desired-state YAML path, or - to read standard input, to write out as a new project.
        #[arg(value_name = "FILE")]
        file: Option<PathBuf>,
        /// yaml, or hcl: with FILE, a new OpenTofu project; without it, hand the deployment over, once, to a new OpenTofu project with its OpenTofu state.
        #[arg(long, value_enum, default_value = "yaml", value_name = "FORMAT")]
        format: ExportFormat,
        /// Write YAML to this file instead of standard output; with --format hcl, the new or empty directory for the project.
        #[arg(short, long, value_name = "PATH", required_if_eq("format", "hcl"))]
        output: Option<PathBuf>,
        /// With FILE, publish managed model services for Docker Desktop without querying the engine.
        #[arg(long, requires = "file")]
        docker_desktop: bool,
    },
    /// Remove owned workloads while retaining persistent data.
    Destroy {
        /// Output format (use json for scripts).
        #[arg(short, long, value_enum, default_value = "text", value_name = "FORMAT")]
        output: OutputFormat,
    },
}

impl Command {
    /// Whether `onboard` offers, requires, or skips Express.
    pub(crate) fn express_mode(&self) -> nemoclaw_onboarding::ExpressMode {
        use nemoclaw_onboarding::ExpressMode;
        match self {
            Self::Onboard { express: true, .. } => ExpressMode::Require,
            Self::Onboard {
                no_express: true, ..
            } => ExpressMode::Off,
            _ => ExpressMode::Offer,
        }
    }

    pub(crate) fn output_format(&self) -> OutputFormat {
        match self {
            Self::Plan { output, .. } | Self::Apply { output, .. } | Self::Destroy { output } => {
                *output
            }
            Self::Diagnostics { .. }
            | Self::Export { .. }
            | Self::Onboard { .. }
            | Self::OpenShell { .. } => OutputFormat::Text,
        }
    }
}

impl Cli {
    /// Refuse what the parser can't: a file is a configuration to write out
    /// as HCL, so the YAML export, which reads the deployment, refuses one.
    pub(crate) fn check(&self) -> Result<(), clap::Error> {
        if let Command::Export {
            file: Some(_),
            format: ExportFormat::Yaml,
            ..
        } = &self.command
        {
            return Err(<Self as clap::CommandFactory>::command().error(
                clap::error::ErrorKind::ArgumentConflict,
                "export takes FILE only with --format hcl; without FILE, it exports the deployment in the state directory",
            ));
        }
        // On plan, apply, and destroy, -o is the output format; on onboard
        // it's the file to write, so a bare format name was likely a format.
        if let Command::Onboard { output, .. } = &self.command
            && let Some(name) = output.to_str()
            && matches!(name, "json" | "text" | "yaml")
        {
            return Err(<Self as clap::CommandFactory>::command().error(
                clap::error::ErrorKind::ValueValidation,
                format!(
                    "onboard's -o names the YAML file to write; for a file called {name} use ./{name}"
                ),
            ));
        }
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use clap::{CommandFactory, error::ErrorKind};

    #[test]
    fn first_deployment_example_supplies_the_image_inspection_engine() {
        use nemoclaw_sdk::{
            config::Document,
            discovery::{DiscoveryQuery, plan_queries},
        };

        let document =
            Document::parse(include_bytes!("../../../examples/agents/openclaw.yaml").as_slice())
                .unwrap();
        let nemoclaw_sdk::config::Gateway::External(gateway) = &document.spec.gateway else {
            panic!("the walkthrough uses an operator-owned gateway");
        };
        assert!(
            !gateway.target.engine().is_empty(),
            "supply the engine holding the sandbox image"
        );
        let queries = plan_queries(&document).unwrap();
        let images: Vec<_> = queries
            .iter()
            .filter_map(|query| match query {
                DiscoveryQuery::Fabric(request) => Some(&request.engine),
                _ => None,
            })
            .collect();
        assert_eq!(images.len(), document.spec.sandboxes.len());
        assert!(
            images
                .iter()
                .all(|engine| *engine == gateway.target.engine())
        );
    }

    #[test]
    fn onboard_accepts_template_and_output_without_deployment_inputs() {
        let cli = Cli::try_parse_from([
            "nemoclaw",
            "onboard",
            "example.yaml",
            "--output",
            "mine.yaml",
        ]);
        assert!(
            cli.is_ok(),
            "onboard must accept a YAML template: {:?}",
            cli.err()
        );
    }

    #[test]
    fn onboard_write_only_defaults_false_and_combines_with_express_or_template() {
        let write_only = |args: &[&str]| {
            let mut all = vec!["nemoclaw", "onboard"];
            all.extend(args);
            let cli = Cli::try_parse_from(all).unwrap();
            let Command::Onboard { write_only, .. } = cli.command else {
                unreachable!();
            };
            write_only
        };
        assert!(!write_only(&[]));
        assert!(write_only(&["--write-only"]));
        assert!(write_only(&["--express", "--write-only"]));
        assert!(write_only(&["example.yaml", "--write-only"]));
    }

    #[test]
    fn onboard_requires_or_skips_express_only_without_a_template() {
        let mode = |args: &[&str]| {
            let mut all = vec!["nemoclaw", "onboard"];
            all.extend(args);
            Cli::try_parse_from(all).map(|cli| match cli.command {
                Command::Onboard { .. } => cli.command.express_mode(),
                _ => unreachable!(),
            })
        };
        use nemoclaw_onboarding::ExpressMode;
        assert_eq!(mode(&[]).unwrap(), ExpressMode::Offer);
        assert_eq!(mode(&["--express"]).unwrap(), ExpressMode::Require);
        assert_eq!(mode(&["--no-express"]).unwrap(), ExpressMode::Off);
        for refused in [
            &["--express", "--no-express"][..],
            &["--express", "example.yaml"][..],
            &["--no-express", "example.yaml"][..],
        ] {
            assert_eq!(
                mode(refused).unwrap_err().kind(),
                ErrorKind::ArgumentConflict,
                "{refused:?}"
            );
        }
    }

    #[test]
    fn lifecycle_commands_default_to_text_and_accept_json() {
        for args in [
            vec!["nemoclaw", "apply", "spark.yaml"],
            vec!["nemoclaw", "destroy"],
        ] {
            assert_eq!(
                Cli::try_parse_from(args.clone())
                    .unwrap()
                    .command
                    .output_format(),
                OutputFormat::Text
            );
            let mut json = args;
            json.extend(["-o", "json"]);
            assert_eq!(
                Cli::try_parse_from(json).unwrap().command.output_format(),
                OutputFormat::Json
            );
        }
    }

    #[test]
    fn progress_modes_are_global_and_output_does_not_change_export_yaml() {
        for (mode, expected) in [
            ("auto", ProgressMode::Auto),
            ("plain", ProgressMode::Plain),
            ("off", ProgressMode::Off),
        ] {
            for args in [
                vec!["nemoclaw", "--progress", mode, "destroy"],
                vec!["nemoclaw", "destroy", "--progress", mode],
            ] {
                assert_eq!(Cli::try_parse_from(args).unwrap().progress, expected);
            }
        }
        let cli = Cli::try_parse_from(["nemoclaw", "export", "-o", "deployment.yaml"]).unwrap();
        assert_eq!(cli.command.output_format(), OutputFormat::Text);
        assert!(
            matches!(cli.command, Command::Export { output: Some(path), .. } if path.as_path() == std::path::Path::new("deployment.yaml"))
        );
    }

    #[test]
    fn command_definitions_are_consistent() {
        Cli::command().debug_assert();
    }

    #[test]
    fn input_is_explicit_and_destroy_preview_excludes_it() {
        for command in ["plan", "apply"] {
            for input in ["spark.yaml", "-"] {
                assert!(Cli::try_parse_from(["nemoclaw", command, input]).is_ok());
            }
            assert_eq!(
                Cli::try_parse_from(["nemoclaw", command])
                    .err()
                    .unwrap()
                    .kind(),
                ErrorKind::MissingRequiredArgument
            );
            assert!(Cli::try_parse_from(["nemoclaw", command, "--file", "spark.yaml"]).is_err());
        }
        assert!(Cli::try_parse_from(["nemoclaw", "plan", "--destroy"]).is_ok());
        assert!(Cli::try_parse_from(["nemoclaw", "plan", "--destroy", "spark.yaml"]).is_err());
    }

    /// Without a file, exporting as HCL hands the saved deployment over to a
    /// project, so it needs the project's directory; YAML stays the default
    /// format.
    #[test]
    fn exporting_the_deployment_as_hcl_requires_an_output_directory() {
        let cli = Cli::try_parse_from([
            "nemoclaw",
            "export",
            "--format",
            "hcl",
            "--output",
            "spark-tofu",
        ])
        .unwrap();
        assert!(matches!(
            &cli.command,
            Command::Export { file: None, format: ExportFormat::Hcl, output: Some(output), docker_desktop: false }
                if output.as_path() == std::path::Path::new("spark-tofu")
        ));
        assert_eq!(cli.command.output_format(), OutputFormat::Text);
        assert!(cli.check().is_ok());
        assert!(matches!(
            Cli::try_parse_from(["nemoclaw", "export"]).unwrap().command,
            Command::Export {
                file: None,
                format: ExportFormat::Yaml,
                output: None,
                docker_desktop: false
            }
        ));
        assert_eq!(
            Cli::try_parse_from(["nemoclaw", "export", "--format", "hcl"])
                .err()
                .unwrap()
                .kind(),
            ErrorKind::MissingRequiredArgument
        );
    }

    /// With a file, exporting as HCL writes the configuration out as a new
    /// project, and needs the project's directory.
    #[test]
    fn exporting_a_file_as_hcl_requires_an_output_directory() {
        for (args, docker_desktop) in [
            (&["--format", "hcl", "--output", "spark-tofu"][..], false),
            (
                &[
                    "--format",
                    "hcl",
                    "--output",
                    "spark-tofu",
                    "--docker-desktop",
                ][..],
                true,
            ),
        ] {
            let cli = Cli::try_parse_from(
                ["nemoclaw", "export", "spark.yaml"]
                    .iter()
                    .chain(args)
                    .copied(),
            )
            .unwrap();
            assert!(matches!(
                &cli.command,
                Command::Export { file: Some(file), format: ExportFormat::Hcl, output: Some(output), docker_desktop: flag }
                    if file.as_path() == std::path::Path::new("spark.yaml")
                        && output.as_path() == std::path::Path::new("spark-tofu")
                        && *flag == docker_desktop
            ));
            assert!(cli.check().is_ok());
        }
        assert_eq!(
            Cli::try_parse_from(["nemoclaw", "export", "spark.yaml", "--format", "hcl"])
                .err()
                .unwrap()
                .kind(),
            ErrorKind::MissingRequiredArgument
        );
    }

    /// A file is a document to write out as HCL, so YAML export refuses it,
    /// and `--docker-desktop` applies only to a file.
    #[test]
    fn a_file_needs_the_hcl_format_and_docker_desktop_needs_a_file() {
        for args in [
            &["nemoclaw", "export", "spark.yaml"][..],
            &[
                "nemoclaw",
                "export",
                "spark.yaml",
                "--format",
                "yaml",
                "--output",
                "spark-out.yaml",
            ][..],
        ] {
            assert_eq!(
                Cli::try_parse_from(args)
                    .unwrap()
                    .check()
                    .err()
                    .unwrap()
                    .kind(),
                ErrorKind::ArgumentConflict,
                "{args:?}"
            );
        }
        assert_eq!(
            Cli::try_parse_from([
                "nemoclaw",
                "export",
                "--format",
                "hcl",
                "--output",
                "spark-tofu",
                "--docker-desktop"
            ])
            .err()
            .unwrap()
            .kind(),
            ErrorKind::MissingRequiredArgument
        );
    }

    #[test]
    fn export_accepts_an_output_path() {
        assert!(Cli::try_parse_from(["nemoclaw", "export", "--output", "spark.yaml"]).is_ok());
    }

    #[test]
    fn plan_accepts_text_and_json_output_for_configuration_and_destroy() {
        for input in ["spark.yaml", "--destroy"] {
            assert_eq!(
                Cli::try_parse_from(["nemoclaw", "plan", input])
                    .unwrap()
                    .command
                    .output_format(),
                OutputFormat::Text
            );
            for flag in ["-o", "--output"] {
                for (format, expected) in
                    [("text", OutputFormat::Text), ("json", OutputFormat::Json)]
                {
                    assert_eq!(
                        Cli::try_parse_from(["nemoclaw", "plan", input, flag, format])
                            .unwrap()
                            .command
                            .output_format(),
                        expected
                    );
                }
            }
        }
        assert_eq!(
            Cli::try_parse_from(["nemoclaw", "plan", "spark.yaml", "-o", "yaml"])
                .err()
                .unwrap()
                .kind(),
            ErrorKind::InvalidValue
        );
    }
    #[test]
    fn every_command_exposes_help_without_operational_inputs() {
        let definition = Cli::command();
        assert!(definition.get_subcommands().next().is_some());
        for command in definition.get_subcommands() {
            let error = Cli::try_parse_from(["nemoclaw", command.get_name(), "--help"])
                .err()
                .unwrap();
            assert_eq!(error.kind(), ErrorKind::DisplayHelp);
            assert!(!error.to_string().trim().is_empty());
        }
    }

    #[test]
    fn only_plans_and_applies_of_a_file_can_discard_sandbox_files() {
        for command in ["plan", "apply"] {
            assert!(
                Cli::try_parse_from(["nemoclaw", command, "--discard-sandbox-files", "spark.yaml"])
                    .is_ok()
            );
        }
        assert!(
            Cli::try_parse_from(["nemoclaw", "plan", "--destroy", "--discard-sandbox-files"])
                .is_err()
        );
    }

    #[test]
    fn unsupported_deployment_command_groups_are_not_aliases() {
        assert!(Cli::try_parse_from(["nemoclaw", "config", "apply"]).is_err());
    }

    #[test]
    fn deployment_options_work_before_and_after_subcommands() {
        for argv in [
            vec![
                "nemoclaw",
                "--state-dir",
                "state",
                "--bundle",
                "bundle",
                "apply",
                "spark.yaml",
            ],
            vec![
                "nemoclaw",
                "apply",
                "spark.yaml",
                "--state-dir",
                "state",
                "--bundle",
                "bundle",
            ],
        ] {
            let cli = Cli::try_parse_from(argv).unwrap();
            assert_eq!(cli.state_dir, PathBuf::from("state"));
            assert_eq!(cli.bundle_dir, Some(PathBuf::from("bundle")));
        }
    }
}
