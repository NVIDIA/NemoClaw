// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! SDK integration tests, linked into one binary so the SDK links once.
//! Each file is a module; helpers under support/ are shared by all of them.

mod apf_policy_authority;
mod api_integration;
#[path = "support/bundle.rs"]
mod bundle;
mod docker_desktop_publication;
mod documentation_revision;
#[path = "support/examples.rs"]
mod examples;
#[cfg(unix)]
#[path = "../../test-support/executable.rs"]
mod executable;
#[path = "../../test-support/kube_api.rs"]
mod kube_api;
#[path = "support/kube_client.rs"]
mod kube_client;
#[path = "support/kube_faults.rs"]
mod kube_faults;
#[path = "support/provider_scope.rs"]
mod provider_scope;
mod sandbox_image_pull;
#[path = "support/scripted_tofu.rs"]
mod scripted_tofu;
#[path = "support/config.rs"]
mod support;
#[path = "../../test-support/http.rs"]
mod transport;
mod travel_team;

#[path = "agent_runtimes.rs"]
mod agent_runtimes;
#[path = "agent_tools.rs"]
mod agent_tools;
#[path = "application_container.rs"]
mod application_container;
#[path = "apply_outputs.rs"]
mod apply_outputs;
#[path = "compile.rs"]
mod compile;
#[path = "config.rs"]
mod config;
#[path = "config_choices.rs"]
mod config_choices;
#[path = "config_diagnostics.rs"]
mod config_diagnostics;
#[path = "config_input.rs"]
mod config_input;
#[path = "config_kinds.rs"]
mod config_kinds;
#[path = "config_kubernetes.rs"]
mod config_kubernetes;
#[path = "config_openshift.rs"]
mod config_openshift;
#[path = "config_scenarios.rs"]
mod config_scenarios;
#[path = "config_schema.rs"]
mod config_schema;
#[path = "config_validation.rs"]
mod config_validation;
#[path = "deployment.rs"]
mod deployment;
#[path = "discovery_graph.rs"]
mod discovery_graph;
#[path = "engine_endpoint.rs"]
mod engine_endpoint;
#[path = "error.rs"]
mod error;
#[path = "explicit_hardware.rs"]
mod explicit_hardware;
#[path = "fabric_compatibility.rs"]
mod fabric_compatibility;
#[path = "gateway_only.rs"]
mod gateway_only;
#[path = "gpu_inventory.rs"]
mod gpu_inventory;
#[path = "hardware_discovery.rs"]
mod hardware_discovery;
#[path = "hardware_profiles.rs"]
mod hardware_profiles;
#[path = "harness_references.rs"]
mod harness_references;
#[path = "inference_connection.rs"]
mod inference_connection;
#[path = "inference_discovery.rs"]
mod inference_discovery;
#[path = "inference_references.rs"]
mod inference_references;
#[path = "inference_settings.rs"]
mod inference_settings;
#[path = "inline_recipe.rs"]
mod inline_recipe;
#[path = "intent_backup.rs"]
mod intent_backup;
#[path = "interface_access.rs"]
mod interface_access;
#[path = "interfaces.rs"]
mod interfaces;
#[path = "json_schema.rs"]
mod json_schema;
#[path = "kubernetes_auth.rs"]
mod kubernetes_auth;
#[path = "kubernetes_cluster.rs"]
mod kubernetes_cluster;
#[path = "kubernetes_cluster_access.rs"]
mod kubernetes_cluster_access;
#[path = "kubernetes_compile.rs"]
mod kubernetes_compile;
#[path = "kubernetes_connect.rs"]
mod kubernetes_connect;
#[path = "kubernetes_connection.rs"]
mod kubernetes_connection;
#[path = "kubernetes_corrupt_receipt.rs"]
mod kubernetes_corrupt_receipt;
#[path = "kubernetes_expired_authentication.rs"]
mod kubernetes_expired_authentication;
#[path = "kubernetes_exposure.rs"]
mod kubernetes_exposure;
#[path = "kubernetes_gateway.rs"]
mod kubernetes_gateway;
#[path = "kubernetes_gateway_settings.rs"]
mod kubernetes_gateway_settings;
#[path = "kubernetes_inference.rs"]
mod kubernetes_inference;
#[path = "kubernetes_interruption.rs"]
mod kubernetes_interruption;
#[path = "kubernetes_lost_create_response.rs"]
mod kubernetes_lost_create_response;
#[path = "kubernetes_managed_compile.rs"]
mod kubernetes_managed_compile;
#[path = "kubernetes_operations.rs"]
mod kubernetes_operations;
#[path = "kubernetes_read_failures.rs"]
mod kubernetes_read_failures;
#[path = "kubernetes_receipt.rs"]
mod kubernetes_receipt;
#[path = "kubernetes_storage.rs"]
mod kubernetes_storage;
#[path = "managed_auth.rs"]
mod managed_auth;
#[path = "managed_engine_socket.rs"]
mod managed_engine_socket;
mod managed_gateway_config;
#[path = "managed_hermes.rs"]
mod managed_hermes;
#[path = "managed_podman.rs"]
mod managed_podman;
#[path = "model_selection.rs"]
mod model_selection;
#[path = "multiple_models.rs"]
mod multiple_models;
#[path = "multiple_providers.rs"]
mod multiple_providers;
#[path = "multiple_sandboxes.rs"]
mod multiple_sandboxes;
#[path = "mutation.rs"]
mod mutation;
#[path = "native_inference.rs"]
mod native_inference;
#[path = "nemotron_serving.rs"]
mod nemotron_serving;
#[path = "network_config.rs"]
mod network_config;
#[path = "network_references.rs"]
mod network_references;
#[path = "observability.rs"]
mod observability;
#[path = "ollama_proxy.rs"]
mod ollama_proxy;
#[path = "plan_credentials.rs"]
mod plan_credentials;
#[path = "plan_placeholder_image.rs"]
mod plan_placeholder_image;
#[path = "provider_references.rs"]
mod provider_references;
#[path = "reference_combinations.rs"]
mod reference_combinations;
#[path = "reference_diagnostics.rs"]
mod reference_diagnostics;
#[path = "refresh.rs"]
mod refresh;
#[path = "replacement_cleanup.rs"]
mod replacement_cleanup;
#[path = "resource_management.rs"]
mod resource_management;
#[path = "retargeting.rs"]
mod retargeting;
#[path = "runtime_boundaries.rs"]
mod runtime_boundaries;
#[path = "runtime_compile.rs"]
mod runtime_compile;
#[path = "sandbox_admission.rs"]
mod sandbox_admission;
#[path = "sandbox_image_upgrade.rs"]
mod sandbox_image_upgrade;
#[path = "service_references.rs"]
mod service_references;
#[path = "service_urls.rs"]
mod service_urls;
#[path = "spark_examples.rs"]
mod spark_examples;
#[path = "ssh_live.rs"]
mod ssh_live;
#[path = "succeeded_state_bindings.rs"]
mod succeeded_state_bindings;
#[path = "telemetry.rs"]
mod telemetry;
#[path = "web_search.rs"]
mod web_search;
