// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use crate::model::Dataset;
use std::fs;
use std::path::Path;

const EMBEDDED_TEMPLATE: &str = include_str!("template.html");

pub fn render_html(dataset: &Dataset) -> Result<String, String> {
    render_html_with_template(dataset, None)
}

pub fn render_html_with_template(
    dataset: &Dataset,
    template_override: Option<&str>,
) -> Result<String, String> {
    let raw_json =
        serde_json::to_string(dataset).map_err(|e| format!("failed to serialize dataset: {e}"))?;
    render_html_from_json(&raw_json, template_override)
}

pub fn render_html_from_json(
    raw_json: &str,
    template_override: Option<&str>,
) -> Result<String, String> {
    // Escape `<` as `\u003c` (valid RFC 8259 JSON; `<` only appears inside JSON string literals)
    // so `</script>`, `<!--`, and `<script>` inside code snippets can never alter HTML5 script parsing.
    let safe_json = raw_json.replace('<', "\\u003c");
    let tpl = template_override.unwrap_or(EMBEDDED_TEMPLATE);
    Ok(tpl.replace("__DATASET_JSON__", &safe_json))
}

pub fn write_html_report(dataset: &Dataset, out_path: &Path) -> Result<usize, String> {
    let html = render_html(dataset)?;
    if let Some(parent) = out_path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create {}: {e}", parent.display()))?;
    }
    let len = html.len();
    fs::write(out_path, html)
        .map_err(|e| format!("failed to write {}: {e}", out_path.display()))?;
    Ok(len)
}
