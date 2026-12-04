# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

# GTC DC examples for Docker targets, examples/gtc-dc/*-dgx-*.yaml and
# *-windows-wsl2-rtx-spark.yaml, compiled unchanged and planned against the
# fixtures with the real OpenShell, Fabric, host, and vLLM providers. Each
# plan must create a managed Docker gateway, the vLLM service that the vLLM
# provider validated for the example's hardware profile and model, and one
# sandbox whose agent uses that service's model at an address its container
# publishes. Nothing is applied: the GPU, the model download, and inference
# need the target host.
#
# The examples for one target differ only in the harness, names, and
# addresses, except that on DGX Station the Deep Agents example serves
# Nemotron 3 Super and the others Nemotron 3.5 Super VL. So DGX Spark plans
# every harness, and each other target one example for each model it serves:
# Hermes and Deep Agents on DGX Station, and Hermes on Windows WSL2 RTX Spark.

# Docker is mocked. Its alias follows from the runner's engine socket.
mock_provider "docker" {
  alias = "engine_23ddaef7520a85fde258e31aae3cf758"

  mock_resource "docker_image" {
    defaults = { image_id = "sha256:0000000000000000000000000000000000000000000000000000000000000001" }
  }
}

# Declare the fixtures for the DGX Spark hermes example before its plan reads them.
run "spark_hermes_fixtures" {
  command = plan

  module {
    source = "./examples/gtc-dc/hermes-dgx-spark"
  }

  plan_options {
    target = [data.fixture_state.setup]
  }
}

run "spark_hermes" {
  command = plan

  module {
    source = "./examples/gtc-dc/hermes-dgx-spark"
  }

  assert {
    condition     = docker_container.managed_gateway_runtime.name == "${module.fixtures.prefix}-gateway"
    error_message = "The plan does not create the deployment's managed gateway."
  }

  assert {
    condition = (
      docker_container.inference_service_inference_super.name == module.fixtures.services.super.name
      && jsondecode(data.vllm_runtime.inference_service_inference_super.spec).hardware.profile == "dgx-spark"
      && jsondecode(data.vllm_runtime.inference_service_inference_super.spec).model.repository == "nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-NVFP4"
    )
    error_message = "The plan does not create the Nemotron Super vLLM service for the dgx-spark profile."
  }

  assert {
    condition = (
      openshell_sandbox.assistant.name == "assistant"
      && data.fabric_harness.assistant_acquired.adapter_id == "nvidia.fabric.hermes"
      && fabric_agent.assistant.models["primary"].model == "nemotron-3-super"
      && contains([for port in docker_container.inference_service_inference_super.ports : "http://${port.ip}:${port.external}/v1"], fabric_agent.assistant.models["primary"].base_url)
    )
    error_message = "The plan does not create the hermes sandbox with its agent on the vLLM service."
  }
}

# Declare the fixtures for the DGX Spark openclaw example before its plan reads them.
run "spark_openclaw_fixtures" {
  command = plan

  module {
    source = "./examples/gtc-dc/openclaw-dgx-spark"
  }

  plan_options {
    target = [data.fixture_state.setup]
  }
}

run "spark_openclaw" {
  command = plan

  module {
    source = "./examples/gtc-dc/openclaw-dgx-spark"
  }

  assert {
    condition     = docker_container.managed_gateway_runtime.name == "${module.fixtures.prefix}-gateway"
    error_message = "The plan does not create the deployment's managed gateway."
  }

  assert {
    condition = (
      docker_container.inference_service_inference_super.name == module.fixtures.services.super.name
      && jsondecode(data.vllm_runtime.inference_service_inference_super.spec).hardware.profile == "dgx-spark"
      && jsondecode(data.vllm_runtime.inference_service_inference_super.spec).model.repository == "nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-NVFP4"
    )
    error_message = "The plan does not create the Nemotron Super vLLM service for the dgx-spark profile."
  }

  assert {
    condition = (
      openshell_sandbox.assistant.name == "assistant"
      && data.fabric_harness.assistant_acquired.adapter_id == "nvidia.fabric.openclaw"
      && fabric_agent.assistant.models["primary"].model == "nemotron-3-super"
      && contains([for port in docker_container.inference_service_inference_super.ports : "http://${port.ip}:${port.external}/v1"], fabric_agent.assistant.models["primary"].base_url)
    )
    error_message = "The plan does not create the openclaw sandbox with its agent on the vLLM service."
  }
}

# Declare the fixtures for the DGX Spark deepagents example before its plan reads them.
run "spark_deepagents_fixtures" {
  command = plan

  module {
    source = "./examples/gtc-dc/deepagents-dgx-spark"
  }

  plan_options {
    target = [data.fixture_state.setup]
  }
}

run "spark_deepagents" {
  command = plan

  module {
    source = "./examples/gtc-dc/deepagents-dgx-spark"
  }

  assert {
    condition     = docker_container.managed_gateway_runtime.name == "${module.fixtures.prefix}-gateway"
    error_message = "The plan does not create the deployment's managed gateway."
  }

  assert {
    condition = (
      docker_container.inference_service_inference_super.name == module.fixtures.services.super.name
      && jsondecode(data.vllm_runtime.inference_service_inference_super.spec).hardware.profile == "dgx-spark"
      && jsondecode(data.vllm_runtime.inference_service_inference_super.spec).model.repository == "nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-NVFP4"
    )
    error_message = "The plan does not create the Nemotron Super vLLM service for the dgx-spark profile."
  }

  assert {
    condition = (
      openshell_sandbox.assistant.name == "assistant"
      && data.fabric_harness.assistant_acquired.adapter_id == "nvidia.fabric.langchain.deepagents"
      && fabric_agent.assistant.models["primary"].model == "nemotron-3-super"
      && contains([for port in docker_container.inference_service_inference_super.ports : "http://${port.ip}:${port.external}/v1"], fabric_agent.assistant.models["primary"].base_url)
    )
    error_message = "The plan does not create the deepagents sandbox with its agent on the vLLM service."
  }
}

# Declare the fixtures for the DGX Station hermes example before its plan reads them.
run "station_hermes_fixtures" {
  command = plan

  module {
    source = "./examples/gtc-dc/hermes-dgx-station"
  }

  plan_options {
    target = [data.fixture_state.setup]
  }
}

run "station_hermes" {
  command = plan

  module {
    source = "./examples/gtc-dc/hermes-dgx-station"
  }

  assert {
    condition     = docker_container.managed_gateway_runtime.name == "${module.fixtures.prefix}-gateway"
    error_message = "The plan does not create the deployment's managed gateway."
  }

  assert {
    condition = (
      docker_container.inference_service_inference_super.name == module.fixtures.services.super.name
      && jsondecode(data.vllm_runtime.inference_service_inference_super.spec).hardware.profile == "dgx-station"
      && jsondecode(data.vllm_runtime.inference_service_inference_super.spec).model.repository == "nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-NVFP4"
    )
    error_message = "The plan does not create the Nemotron 3.5 Super VL vLLM service for the dgx-station profile."
  }

  assert {
    condition = (
      openshell_sandbox.assistant.name == "assistant"
      && data.fabric_harness.assistant_acquired.adapter_id == "nvidia.fabric.hermes"
      && fabric_agent.assistant.models["primary"].model == "nemotron-3.5-super-vl"
      && contains([for port in docker_container.inference_service_inference_super.ports : "http://${port.ip}:${port.external}/v1"], fabric_agent.assistant.models["primary"].base_url)
    )
    error_message = "The plan does not create the hermes sandbox with its agent on the vLLM service."
  }
}

# Declare the fixtures for the DGX Station deepagents example before its plan reads them.
run "station_deepagents_fixtures" {
  command = plan

  module {
    source = "./examples/gtc-dc/deepagents-dgx-station"
  }

  plan_options {
    target = [data.fixture_state.setup]
  }
}

run "station_deepagents" {
  command = plan

  module {
    source = "./examples/gtc-dc/deepagents-dgx-station"
  }

  assert {
    condition     = docker_container.managed_gateway_runtime.name == "${module.fixtures.prefix}-gateway"
    error_message = "The plan does not create the deployment's managed gateway."
  }

  assert {
    condition = (
      docker_container.inference_service_inference_super.name == module.fixtures.services.super.name
      && jsondecode(data.vllm_runtime.inference_service_inference_super.spec).hardware.profile == "dgx-station"
      && jsondecode(data.vllm_runtime.inference_service_inference_super.spec).model.repository == "nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-NVFP4"
    )
    error_message = "The plan does not create the Nemotron Super vLLM service for the dgx-station profile."
  }

  assert {
    condition = (
      openshell_sandbox.assistant.name == "assistant"
      && data.fabric_harness.assistant_acquired.adapter_id == "nvidia.fabric.langchain.deepagents"
      && fabric_agent.assistant.models["primary"].model == "nemotron-3-super"
      && contains([for port in docker_container.inference_service_inference_super.ports : "http://${port.ip}:${port.external}/v1"], fabric_agent.assistant.models["primary"].base_url)
    )
    error_message = "The plan does not create the deepagents sandbox with its agent on the vLLM service."
  }
}

# Declare the fixtures for the Windows WSL2 RTX Spark hermes example before its plan reads them.
run "rtx_spark_hermes_fixtures" {
  command = plan

  module {
    source = "./examples/gtc-dc/hermes-windows-wsl2-rtx-spark"
  }

  plan_options {
    target = [data.fixture_state.setup]
  }
}

run "rtx_spark_hermes" {
  command = plan

  module {
    source = "./examples/gtc-dc/hermes-windows-wsl2-rtx-spark"
  }

  assert {
    condition     = docker_container.managed_gateway_runtime.name == "${module.fixtures.prefix}-gateway"
    error_message = "The plan does not create the deployment's managed gateway."
  }

  assert {
    condition = (
      docker_container.inference_service_inference_super.name == module.fixtures.services.super.name
      && jsondecode(data.vllm_runtime.inference_service_inference_super.spec).hardware.profile == "rtx-spark"
      && jsondecode(data.vllm_runtime.inference_service_inference_super.spec).model.repository == "nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-NVFP4"
    )
    error_message = "The plan does not create the Nemotron Super vLLM service for the rtx-spark profile."
  }

  assert {
    condition = (
      openshell_sandbox.assistant.name == "assistant"
      && data.fabric_harness.assistant_acquired.adapter_id == "nvidia.fabric.hermes"
      && fabric_agent.assistant.models["primary"].model == "nemotron-3-super"
      && contains([for port in docker_container.inference_service_inference_super.ports : "http://${port.ip}:${port.external}/v1"], fabric_agent.assistant.models["primary"].base_url)
    )
    error_message = "The plan does not create the hermes sandbox with its agent on the vLLM service."
  }
}
