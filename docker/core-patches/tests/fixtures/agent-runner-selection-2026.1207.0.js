function runnerAdaptersAvailable(harness, driver, disabledTypes) {
    const disabled = new Set(disabledTypes);
    return !!paperclipRunnerProfileForHarness(harness)
        && !disabled.has(harness) && !disabled.has("paperclip_runner")
        && !!findActiveServerAdapter(harness) && !!findActiveServerAdapter("paperclip_runner")
        && !hasActiveAdapterOverride(harness) && !hasActiveAdapterOverride("paperclip_runner")
        && isEnvironmentDriverSupportedForAdapter("paperclip_runner", driver);
}
export function agentRunnerAvailability(harness, target = localAgentRunnerTarget(), disabledTypes = localDisabledTypes()) {
    if (harness === "cursor_cloud") {
        if (target.executionMode === "kubernetes")
            return { supportedRunners: [], defaultRunner: "legacy" };
        const controller = localAgentRunnerTarget();
        const supported = runnerAdaptersAvailable(harness, "local", disabledTypes)
            && paperclipRunnerSupportsPlatform(harness, controller.platform, controller.architecture, controller.libc, controller.glibcVersion);
        const legacy = isEnvironmentDriverSupportedForAdapter(harness, target.driver);
        return { supportedRunners: [...(supported ? ["paperclip"] : []), ...(legacy ? ["legacy"] : [])],
            defaultRunner: legacy || !supported ? "legacy" : "paperclip" };
    }
    if (target.driver === "unavailable")
        return { supportedRunners: [], defaultRunner: "legacy" };
    if (target.runnerTasks && target.supportedAdapters && (harness === "paperclip_runner"
        ? target.supportedAdapters.length === 0 : !target.supportedAdapters.includes(harness))) {
        return { supportedRunners: [], defaultRunner: "legacy" };
    }
    if (target.runnerTasks || target.managedCloudImage) {
        return runnerAdaptersAvailable(harness, target.driver, disabledTypes)
            ? { supportedRunners: target.runnerTasks ? ["paperclip"] : ["paperclip", "legacy"], defaultRunner: "paperclip" }
            : { supportedRunners: ["legacy"], defaultRunner: "legacy" };
    }
    const supported = runnerAdaptersAvailable(harness, target.driver, disabledTypes)
        && (target.driver !== "sandbox" || Boolean(target.platform && target.architecture
            && (target.platform !== "linux" || (target.libc === "glibc" && target.glibcVersion))))
        && (["claude_local", "grok_local"].includes(harness)
            ? !!target.platform && paperclipRunnerSupportsPlatform(harness, target.platform, target.architecture ?? "", target.libc, target.glibcVersion)
            : !target.platform || paperclipRunnerSupportsPlatform(harness, target.platform, target.architecture ?? "", target.libc, target.glibcVersion));
    const automatic = supported && !(harness === "claude_local" && target.driver === "ssh" && target.platform === "darwin");
    return { supportedRunners: supported ? ["paperclip", "legacy"] : ["legacy"], defaultRunner: automatic ? "paperclip" : "legacy" };
}
