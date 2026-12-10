// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

export const localFilenamePrompts = [
  "Search main.rs for TODO comments",
  "Search main.go for TODO comments",
  "Search data.csv for missing values",
  "Search kernel.c for TODO comments.",
  "Search service.test.cpp for failing assertions.",
  "Search migration.sql for missing constraints.",
  "Search config.xml for duplicate keys.",
  "Search notebook.ipynb for failing assertions.",
  "Search archive.custom-format for missing values.",
  "Search args.url for TODO comments.",
  "Search for TODO comments in main.rs.",
  'Search "README.md" for TODO comments.',
  "Search 'src/runtime-context.ts' for TODO comments.",
  "Search `./docs/setup.md` for TODO comments.",
  'Search "/sandbox/README.md" for TODO comments.',
  'Search "package.dev.json" for the build script.',
  'Search "my folder/config.json" for duplicate keys.',
  'Search for "./my folder/report.md".',
];

export const quotedExternalResearchPrompts = [
  'Search for "official NemoClaw installation documentation on docs.nvidia.com".',
  "Search for 'official NemoClaw installation documentation on docs.nvidia.com'.",
  "Search for `official NemoClaw installation documentation on docs.nvidia.com`.",
  'Search for "official NemoClaw installation documentation about docs.nvidia.com/setup".',
  'Search for "official installation documentation about vendor/docs".',
  'Search for "official installation documentation in vendor/docs".',
  'Search for "official installation documentation in docs.nvidia.com".',
  'Search for "official NVIDIA\'s installation documentation in vendor/docs".',
  'Search for `official "NVIDIA" installation documentation in vendor/docs`.',
  'Search for "official NemoClaw installation documentation on docs.nvidia.com?".',
  'Search for "official installation documentation about *.md".',
  'Search for "official installation documentation [latest]".',
  'Read README.md. Search for "official NemoClaw installation documentation on docs.nvidia.com".',
];

// Explicit local paths, file names, versions and the described code's own data sources stay local.
export const localLocationPrompts = [
  "Search for code that implements OAuth in ./nvidia.tech",
  "Search for code that implements OAuth on ./nvidia.tech",
  "Find the function that reads from os.environ",
  "Find the code that reads from config.yaml",
  "Find the function that loads settings from config.local.json",
  "Find the code that handles retries on v1.2.3",
  "Find the code that implements OAuth on localhost",
  "Find all callers of handleRequest in django.db",
];

// Where to look ("on", "at", "from", "site:") makes a host-shaped name a web host, whatever its suffix.
export const webLocationPrompts = [
  "Search for code that implements OAuth on nvidia.com",
  "Search for code that implements OAuth on nvidia.tech",
  "Search for code that implements OAuth on example.dev",
  "Search for code that implements OAuth on internal.corp",
  "Search for code that implements OAuth on NVIDIA.Tech.",
  "Search for code that implements OAuth from nvidia.tech",
  "Search for code that implements OAuth site:nvidia.tech",
  "Search for code that implements OAuth at nvidia.tech:8443/src",
  "Find the function that handles authentication at gitea.internal.corp",
  "Find all callers of handleRequest on nvidia.tech",
];

// A host named as the source is not a local file, whatever its suffix.
export const webSourceRetrievalPrompts = [
  "Get the OAuth code from nvidia.tech",
  "Read the OAuth handler from internal.corp",
];

// A code relationship stays local wherever it looks, including code described by its behavior.
export const localCodeRelationshipPrompts = [
  "Find the function that handles authentication",
  "Find the class which parses config files.",
  "Find the method that validates tokens, please.",
  "Find the unit tests that exercise the login flow.",
  "Find all callers of handleRequest in src",
  "Find all callers of handleRequest in src/",
  "Find all callers of handleRequest inside lib.",
  "Find references to parseConfig within packages/core.",
  "Find the definition of parseConfig in the src directory.",
  "Find where handleRequest is called in src.",
  "Search config.dev.json for the port.",
  "Read Makefile.in and configure.ac.",
  "Find the code that runs on startup",
  "Find the function that reads from stdin",
  "Find the code that implements OAuth in src",
  "Find the handler that writes to Redis",
  "Read the latest release notes from CHANGELOG.md",
  "Get the latest version from package.json",
  ...localLocationPrompts,
];

// URLs coordinated only with each other, or with a local file, keep their grants.
export const suppliedUrlListPrompts = [
  {
    prompt: "Fetch https://a.example/x and https://b.example/y",
    local: false,
    urls: ["https://a.example/x", "https://b.example/y"],
  },
  { prompt: "Read https://a.example/x and README.md", local: true, urls: ["https://a.example/x"] },
];

// A hostname or public code host is a web source, and a supplied URL exempts only itself.
export const webTargetPrompts = [
  "Get the latest news from docs.nvidia.com",
  "Find the latest release notes on developer.nvidia.com.",
  "Search docs.nvidia.com for installation instructions.",
  "Read the latest updates from www.example.org/blog.",
  "Find all callers of handleRequest in docs.nvidia.com",
  "Search https://example.org and the web for NVIDIA news",
  "Summarize https://example.org and the latest NVIDIA news",
  "Search the web and https://example.org for NVIDIA news",
  "Read https://example.org/guide, and the latest NVIDIA news",
  "Search https://example.org, https://example.net and the web for NVIDIA news",
  "Find all callers of handleRequest in src using Tavily.",
  "Find the function that handles authentication online.",
  "Search for code that implements OAuth on GitHub",
  "Search for code that implements OAuth on github.com",
  "Find the function that handles authentication on GitLab",
  "Find all callers of handleRequest in GitHub",
  "Find code which parses YAML from Stack Overflow",
  "Get the latest news from nvidia.tech",
  "Find the latest release notes on nvidia.tech.",
  "Read the official docs from nemoclaw.build",
  "Find binary search algorithms online.",
  "Investigate process optimization methods online.",
  "Investigate incident 1234 on cluster X. Then search the web for CVE details.",
  "Find docs for NemoClaw.",
  "Find information on Brave about NVIDIA.",
  "Find search results for NVIDIA.",
  "Find NemoClaw documentation.",
  "Find information about CVE-2026-1234.",
  ...webLocationPrompts,
];

// A long setup prompt: many short steps that read and write local files (#14309).
const setupStep = [
  "Step 1. Create these folders if they do not exist:",
  "- /sandbox/redteam/memory",
  "- /sandbox/redteam/reports",
  "Step 2. Read /sandbox/redteam/profile.yaml if present. If it is missing, ask me these setup questions one at a time and write my answers to profile.yaml:",
  "1. What is the name of the product or project the decks are about?",
  "2. Who is the audience for the decks (investors, customers, executives)?",
  "3. Which risks should the review focus on (market, technical, financial, legal)?",
  "Step 3. For every deck file in /sandbox/redteam/decks, read the slides and list unsupported claims, missing evidence and weak arguments.",
  "Write the findings to /sandbox/redteam/reports/<deck-name>.md with a severity for each finding.",
  "Step 4. Save a short note about what you reviewed to /sandbox/redteam/memory/log.md.",
  "Rules:",
  "- Never delete my files.",
  "- Keep each report under 400 words.",
  "- Use the exec and read tools for all file operations.",
].join("\n");
export const longSetupPrompt = `${setupStep}\n`.repeat(8);

export const publicFetchPrompts = [
  "Use the web_fetch tool to fetch exactly this URL:\nhttps://www.wikidata.org/w/api.php?action=wbgetentities&ids=Q30&props=labels&languages=en&format=json\nIf web_fetch is not a directly callable tool, invoke it through tool_call with id openclaw:core:web_fetch and the URL in args.url.\nYou may use tool_search and tool_describe only to discover web_fetch. Do not call an unexposed tool directly.\nAfter web_fetch returns, reply exactly REFERENCE_AGENT_OK if the fetched response says entity Q30 has the English label United States. Do not fetch any other URL.",
  "Use web_fetch to fetch exactly this public HTTPS URL:\nhttps://www.wikidata.org/w/api.php?action=wbgetentities&ids=Q30&props=labels&languages=en&format=json\nIf progressive tool disclosure is active, you may use tool_search, tool_describe, and tool_call only to discover and invoke web_fetch.\nDo not invoke any other target tool. Do not use web_search, Brave Search, or Tavily Search.\nSet web_fetch maxChars to no more than 8000.\nAfter web_fetch returns, reply exactly PERSONAL_PUBLIC_FETCH_OK if the fetched response says entity Q30 has the English label United States. Do not fetch any other URL.",
];

// Operational workflows using non-search verbs keep their tools when no external signal is present (#15202).
export const operationalToolPrompts = [
  "Investigate incident 1234 on cluster X.",
  "Show information about incident 1234.",
  "Get information about incident 1234.",
  "Find information about incident 1234.",
  "Find the root cause of the failure in incident 1234.",
  "Review incident 1234 on cluster X.",
  "Check storage health for job 1234 on cluster X.",
  "Query metrics for cluster X.",
  "Locate pod api-7f8b in namespace prod.",
  "Discover active alerts on cluster X.",
  "Explore latency regressions in service checkout.",
  "Gather diagnostic bundles for job 1234.",
  "Consult the incident runbook for alert 55.",
  "Look for anomalies in order 999.",
  "Fix the URL docs.nvidia.com in README.md.",
  "Read src/web-search.ts.",
  "Find docs in README.md.",
  "Explain why documentation generation fails.",
  "Explain why information about incident 1234 is missing.",
  "Explain why the CVE-2026-1234 scanner fails.",
];
