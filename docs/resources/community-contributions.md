<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sharing Community Solutions

The NemoClaw Agent Configs guides describe behavior that the project supports and maintains.
[NVIDIA NemoClaw Community](https://github.com/NVIDIA/nemoclaw-community) hosts community recipes, showcases, custom integrations, and complete solution workflows, including recipes with deployment YAML, skills, and supporting services.

A solution can work correctly without becoming a supported NemoClaw product surface.

<Warning>

Passing tests, building successfully, or working in one environment does not establish product approval.
Canonical documentation commits the project to compatibility, security review, lifecycle support, and maintenance.

</Warning>

## Choosing Where to Contribute

Use the repository whose ownership model matches the contribution.

| Contribution | Destination |
|---|---|
| Documentation for behavior that NemoClaw Agent Configs already implements and maintains | NemoClaw repository |
| Implementation of an accepted NemoClaw issue or design decision | NemoClaw repository |
| Deployment recipe that combines NemoClaw with a third-party agent skill, tool, or service | NemoClaw Community repository |
| [Derived agent image](../build-deploy/derived-images.md) that adds a third-party tool stack | NemoClaw Community repository |
| End-to-end solution for a specific use case, or a showcase | NemoClaw Community repository |
| Proposal for a new supported product surface | NemoClaw Discussion before implementation or documentation |

## Contributing to the NemoClaw Repository

Submit a product or documentation contribution to the NemoClaw repository only when all of the following conditions are met:

- The contribution implements supported behavior or an accepted product decision.
- The affected functionality has a clear maintainer and long-term owner.
- Compatibility, upgrade, security, and lifecycle expectations are defined.
- Tests validate the supported behavior at the appropriate boundary.
- The documentation describes the maintained implementation instead of serving as its first definition.

If a contribution would lead users to believe that NemoClaw supports a new integration, workflow, or third-party stack, get maintainer agreement on that product decision before opening the implementation or documentation pull request.
Follow [CONTRIBUTING.md](../../CONTRIBUTING.md) for the contribution process.

## Contributing to NemoClaw Community

Submit a solution to NemoClaw Community when it combines NemoClaw with components or workflows that the core project does not maintain.

Common community contributions include:

- Deployment YAML for a particular use case, with the skills and supporting services it needs.
- Derived agent images with third-party tool stacks.
- Application-specific agents and automation workflows.
- Deployment recipes and showcases for particular environments.
- Working solutions that demonstrate demand for a possible future product capability.

[Browse examples](https://nvidia.github.io/nemoclaw-community/) or [contribute an example](https://github.com/NVIDIA/nemoclaw-community/blob/main/CONTRIBUTING.md#add-a-new-example).
Each recipe states the NemoClaw version it targets.
Use a recipe that targets NemoClaw Agent Configs, whose releases start at `v0.1.0`; NemoClaw v0 releases are `v0.0.x`.

Community placement doesn't imply that a solution is insecure or low quality.
It keeps ownership and support expectations accurate while letting users share useful work.

## Proposing Promotion Into NemoClaw

A community solution might later become a supported NemoClaw capability.

Start a [NemoClaw Discussion](https://github.com/NVIDIA/NemoClaw/discussions) to establish product scope, ownership, lifecycle expectations, and acceptance criteria.
If maintainers accept the proposal, implement and validate the supported capability before adding it to the NemoClaw Agent Configs guides.

## Reviewing Product Scope Before Approval

Reviewers must evaluate product alignment before technical merge readiness.
Ask the following questions:

- Does the pull request document or implement behavior that NemoClaw already supports?
- Would merging the pull request create a new support promise or product surface?
- Is there an accepted issue or design decision for that scope?
- Who owns compatibility, upgrades, security review, testing, and user support?
- Would the contribution remain valuable as a community solution without becoming a core feature?

Don't approve a pull request only because the implementation works or automated checks pass.
When the product decision is missing, request maintainer agreement or route the contribution to NemoClaw Community.
