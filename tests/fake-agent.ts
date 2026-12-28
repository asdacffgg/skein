import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";

let currentModel = "fake/default";
let currentEffort = "default";
let currentMode = "build";
let cancelled = false;

const stream = acp.ndJsonStream(
	Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
	Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
);

const app = acp.agent({ name: "fake-agent" });

app.onRequest("initialize", () => ({
	protocolVersion: acp.PROTOCOL_VERSION,
	agentInfo: { name: "FakeAgent", version: "1.0.0" },
	agentCapabilities: {},
}));

app.onRequest("session/new", () => ({
	sessionId: "ses_fake_1",
	configOptions: [
		{
			id: "model",
			name: "Model",
			category: "model",
			type: "select",
			currentValue: currentModel,
			options: [
				{ value: "fake/default", name: "Fake Default" },
				{ value: "fake/fast", name: "Fake Fast" },
			],
		},
		{
			id: "effort",
			name: "Effort",
			type: "select",
			currentValue: currentEffort,
			options: [
				{ value: "low", name: "Low" },
				{ value: "high", name: "High" },
			],
		},
		{
			id: "mode",
			name: "Mode",
			type: "select",
			currentValue: currentMode,
			options: [
				{ value: "build", name: "Build" },
				{ value: "plan", name: "Plan" },
			],
		},
	],
}));

app.onRequest("session/set_config_option", (cx) => {
	const value = "value" in cx.params ? String(cx.params.value) : "";
	if (cx.params.configId === "model") currentModel = value;
	if (cx.params.configId === "effort") currentEffort = value;
	if (cx.params.configId === "mode") currentMode = value;
	return { configOptions: [] };
});

app.onNotification("session/cancel", () => {
	cancelled = true;
});

app.onRequest("session/prompt", async (cx) => {
	cancelled = false;
	const promptText = cx.params.prompt
		.map((b) => (b.type === "text" ? b.text : ""))
		.join("")
		.trim();

	if (promptText.includes("HANG")) {
		await new Promise<void>((resolve) => {
			const timer = setInterval(() => {
				if (cancelled) {
					clearInterval(timer);
					resolve();
				}
			}, 10);
		});
		return { stopReason: "cancelled" };
	}

	if (promptText.includes("ASK_PERMISSION")) {
		const perm = await cx.client.request("session/request_permission", {
			sessionId: cx.params.sessionId,
			toolCall: { toolCallId: "tc_1", title: "write" },
			options: [
				{ optionId: "allow_1", name: "Allow once", kind: "allow_once" },
				{ optionId: "reject_1", name: "Reject once", kind: "reject_once" },
			],
		});
		const selected = perm.outcome.outcome === "selected" ? perm.outcome.optionId : "cancelled";
		await cx.client.notify("session/update", {
			sessionId: cx.params.sessionId,
			update: {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: `mode=${currentMode} perm=${selected}` },
			},
		});
		return { stopReason: "end_turn" };
	}

	const reply = `PASS: model=${currentModel} effort=${currentEffort} mode=${currentMode}`;
	await cx.client.notify("session/update", {
		sessionId: cx.params.sessionId,
		update: {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: reply },
		},
	});
	await cx.client.notify("session/update", {
		sessionId: cx.params.sessionId,
		update: {
			sessionUpdate: "usage_update",
			used: 42,
			size: 1000,
			cost: { amount: 0.00123, currency: "USD" },
		},
	});
	return { stopReason: "end_turn" };
});

await app.connect(stream).closed;
