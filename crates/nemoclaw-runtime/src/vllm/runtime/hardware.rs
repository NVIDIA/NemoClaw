// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use crate::{
    CancellationToken, Error,
    hardware::Capacity,
    vllm::{Service, hardware_capacity},
};
use std::time::Duration;
pub(crate) fn memory() -> Result<Capacity, Error> {
    crate::hardware::linux::memory()
}
async fn observe(cancel: &CancellationToken) -> Result<Capacity, Error> {
    #[cfg(test)]
    if let Some(capacity) = super::tests::simulated_host() {
        return Ok(capacity);
    }
    let mut capacity = memory()?;
    let gpu = crate::hardware::nvidia::populate(&mut capacity);
    tokio::select! {
        biased;
        () = cancel.cancelled() => return Err(Error::Cancelled),
        result = tokio::time::timeout(Duration::from_secs(30), gpu) => {
            result.map_err(|_| Error::State("GPU availability observation timed out"))??
        }
    }
    Ok(capacity)
}

pub(super) async fn before_prepare(
    spec: &Service,
    cancel: &CancellationToken,
) -> Result<(), Error> {
    // Inline recipes retain their own preparation and verification sequence.
    if spec.hardware.is_some() {
        hardware_capacity::check_compatibility(spec, &observe(cancel).await?)?;
    }
    Ok(())
}

pub(crate) async fn before_start(
    spec: &Service,
    cancel: &CancellationToken,
) -> Result<Capacity, Error> {
    // Preparation can take hours. Check the GPU now visible and its current headroom.
    let mut capacity = observe(cancel).await?;
    hardware_capacity::check_memory(spec, &capacity, true)?;
    if hardware_capacity::uses_gpu_carveout(spec, &capacity) {
        // Use the same CUDA memory view as vLLM. Python and torch already belong
        // to this serving image; the host-side collector needs neither.
        let mut command = tokio::process::Command::new("python3");
        command.args(["-c", "import torch; print(torch.cuda.mem_get_info()[1])"]);
        capacity.cuda_total = Some(cuda_total(command, cancel).await?);
    }
    Ok(capacity)
}

async fn cuda_total(
    mut command: tokio::process::Command,
    cancel: &CancellationToken,
) -> Result<u64, Error> {
    use std::process::Stdio;
    command
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stderr(Stdio::null());
    let output = tokio::select! {
        biased;
        () = cancel.cancelled() => return Err(Error::Cancelled),
        result = tokio::time::timeout(Duration::from_secs(30), command.output()) => {
            result.map_err(|_| Error::State("CUDA memory observation timed out"))?
                .map_err(|_| Error::State("CUDA memory observation failed"))?
        }
    };
    if !output.status.success() || output.stdout.len() > 32 {
        return Err(Error::State(
            "CUDA memory observation failed or exceeded limit",
        ));
    }
    std::str::from_utf8(&output.stdout)
        .ok()
        .and_then(|text| text.trim().parse::<u64>().ok())
        .filter(|total| *total > 0 && *total <= 4096 * crate::hardware::GIB)
        .ok_or(Error::State("CUDA memory observation is incomplete"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn cancelled_hardware_observation_returns_interruption() {
        let cancel = CancellationToken::new();
        cancel.cancel();
        assert!(matches!(observe(&cancel).await, Err(Error::Cancelled)));
    }

    #[tokio::test]
    async fn cuda_observation_requires_a_successful_bounded_counter() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("python");
        for (body, expected) in [
            ("echo 117186465792", Some(117_186_465_792)),
            ("echo 117186465792; exit 1", None),
            ("echo 0", None),
            ("echo 4398046511105", None),
            ("echo unavailable", None),
            ("echo '117186465792 117186465792'", None),
            ("echo 111111111111111111111111111111111", None),
        ] {
            crate::executable::write_executable(&path, format!("#!/bin/sh\n{body}\n"));
            let result = cuda_total(
                tokio::process::Command::new(&path),
                &CancellationToken::new(),
            )
            .await;
            match expected {
                Some(total) => assert_eq!(result.unwrap(), total),
                None => assert!(result.is_err(), "{body}"),
            }
        }
    }

    #[tokio::test(start_paused = true)]
    async fn cuda_observation_times_out_and_honors_cancellation() {
        // A FIFO blocks the fake query without a child process to outlive it.
        let root = tempfile::tempdir().unwrap();
        let fifo = root.path().join("wait");
        assert!(
            std::process::Command::new("mkfifo")
                .arg(&fifo)
                .status()
                .unwrap()
                .success()
        );
        let command = || {
            let mut c = tokio::process::Command::new("cat");
            c.arg(&fifo);
            c
        };
        let cancel = CancellationToken::new();
        let pending = cuda_total(command(), &cancel);
        tokio::pin!(pending);
        tokio::select! {
            biased;
            result = &mut pending => panic!("query finished before timeout: {result:?}"),
            () = tokio::time::sleep(Duration::from_secs(1)) => {}
        }
        tokio::time::advance(Duration::from_secs(30)).await;
        assert!(pending.await.unwrap_err().to_string().contains("timed out"));
        cancel.cancel();
        assert!(matches!(
            cuda_total(command(), &cancel).await,
            Err(Error::Cancelled)
        ));
    }
}
