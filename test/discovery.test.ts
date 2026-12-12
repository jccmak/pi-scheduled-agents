// Bundled with esbuild (obsidian stubbed) and run with `node --test`. See `npm test`.
import assert from "node:assert/strict";
import * as http from "node:http";
import { AddressInfo } from "node:net";
import { test } from "node:test";
import { probe, testToolCall } from "../src/models/discovery";

type Reply = { status?: number; body: unknown };

/** Start a local server that answers every POST with `reply`; `seen` records the request bodies. */
async function serve(reply: (body: any) => Reply, seen: any[] = []): Promise<{ url: string; close: () => Promise<void> }> {
	const server = http.createServer((req, res) => {
		let raw = "";
		req.on("data", (c) => (raw += c));
		req.on("end", () => {
			const body = JSON.parse(raw || "{}");
			seen.push(body);
			const r = reply(body);
			res.writeHead(r.status ?? 200, { "Content-Type": "application/json" });
			res.end(typeof r.body === "string" ? r.body : JSON.stringify(r.body));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}/v1`,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

/** Chat completion whose first choice calls record_number with the given arguments. */
function toolCall(args: unknown): Reply {
	return {
		body: {
			choices: [
				{
					message: {
						role: "assistant",
						content: null,
						tool_calls: [{ id: "call_1", type: "function", function: { name: "record_number", arguments: args } }],
					},
					finish_reason: "tool_calls",
				},
			],
		},
	};
}

test("a tool call with JSON-string arguments passes", async () => {
	const seen: any[] = [];
	const s = await serve(() => toolCall('{"n": 7}'), seen);
	try {
		const r = await testToolCall(s.url, "m", undefined, 5000);
		assert.equal(r.ok, true, r.error);
		assert.equal(typeof r.latencyMs, "number");
		// The request carries the tool and asks for auto choice, as the contract requires.
		const req = seen[0];
		assert.equal(req.tool_choice, "auto");
		assert.equal(req.stream, false);
		assert.equal(req.tools[0].function.name, "record_number");
		assert.deepEqual(req.tools[0].function.parameters.required, ["n"]);
	} finally {
		await s.close();
	}
});

test("a tool call with object arguments passes", async () => {
	const s = await serve(() => toolCall({ n: 7 }));
	try {
		assert.equal((await testToolCall(s.url, "m")).ok, true);
	} finally {
		await s.close();
	}
});

test("a tool call with the number as a string passes", async () => {
	const s = await serve(() => toolCall('{"n": "7"}'));
	try {
		assert.equal((await testToolCall(s.url, "m")).ok, true);
	} finally {
		await s.close();
	}
});

test("a text-only answer fails with no-tool-call", async () => {
	const s = await serve(() => ({ body: { choices: [{ message: { role: "assistant", content: "Seven." }, finish_reason: "stop" }] } }));
	try {
		const r = await testToolCall(s.url, "m");
		assert.equal(r.ok, false);
		assert.equal(r.reason, "no-tool-call");
		assert.equal(r.error, "The model answered in text instead of calling the tool.");
	} finally {
		await s.close();
	}
});

test("invalid argument JSON fails with bad-arguments", async () => {
	const s = await serve(() => toolCall("{n: 7"));
	try {
		const r = await testToolCall(s.url, "m");
		assert.equal(r.ok, false);
		assert.equal(r.reason, "bad-arguments");
		assert.equal(r.error, "The model called the tool with invalid arguments.");
	} finally {
		await s.close();
	}
});

test("a wrong value for n fails with bad-arguments", async () => {
	const s = await serve(() => toolCall('{"n": 5}'));
	try {
		const r = await testToolCall(s.url, "m");
		assert.equal(r.ok, false);
		assert.equal(r.reason, "bad-arguments");
	} finally {
		await s.close();
	}
});

test("HTTP 400 fails without exposing an echoed server error body", async () => {
	const s = await serve(() => ({
		status: 400,
		body: { error: { message: "Jinja template error: tools are not supported by this chat template" } },
	}));
	try {
		const r = await testToolCall(s.url, "m");
		assert.equal(r.ok, false);
		assert.equal(r.reason, "http");
		assert.equal(r.error, "Chat endpoint returned HTTP 400.");
	} finally {
		await s.close();
	}
});

test("HTTP 500 does not expose an arbitrary plain-string server error", async () => {
	const s = await serve(() => ({ status: 500, body: { error: "boom from the server" } }));
	try {
		const r = await testToolCall(s.url, "m");
		assert.equal(r.reason, "http");
		assert.equal(r.error, "Chat endpoint returned HTTP 500.");
	} finally {
		await s.close();
	}
});

test("model discovery redacts URL userinfo, query values, and response bodies", async () => {
	const server = http.createServer((_req, res) => {
		res.writeHead(500, { "Content-Type": "text/plain" });
		res.end("echoed credential secret-from-body");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	try {
		const result = await probe(`http://user:pass@127.0.0.1:${port}/v1?token=secret-query`);
		assert.equal(result.error, "Server returned HTTP 500 while listing models.");
		assert.doesNotMatch(JSON.stringify(result), /user|pass|secret|echoed/);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

test("a missing model-list endpoint shows only the sanitized configured address", async () => {
	const server = http.createServer((_req, res) => { res.writeHead(404); res.end("secret body"); });
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	try {
		const result = await probe(`http://user:pass@127.0.0.1:${port}/v1?token=secret-query`);
		assert.match(result.error ?? "", new RegExp(`127\\.0\\.0\\.1:${port}`));
		assert.doesNotMatch(result.error ?? "", /user|pass|secret/);
		assert.match(result.error ?? "", /enter a model ID manually/i);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

test("the tool test allows 1024 tokens, so a reasoning model has room to call the tool", async () => {
	const seen: any[] = [];
	const s = await serve(() => toolCall('{"n": 7}'), seen);
	try {
		await testToolCall(s.url, "m", undefined, 5000);
		assert.equal(seen[0].max_tokens, 1024);
	} finally {
		await s.close();
	}
});

test("a reply cut off by the token limit fails with no-tool-call and says the model ran out of tokens", async () => {
	const s = await serve(() => ({
		body: { choices: [{ message: { role: "assistant", content: null, reasoning_content: "Let me think about this..." }, finish_reason: "length" }] },
	}));
	try {
		const r = await testToolCall(s.url, "m");
		assert.equal(r.ok, false);
		assert.equal(r.reason, "no-tool-call");
		assert.equal(r.error, "The model ran out of tokens before calling the tool (a thinking model may need more room).");
	} finally {
		await s.close();
	}
});

test("a tool call written as <tool_call> text fails with the --jinja advice", async () => {
	const text = '<tool_call>\n{"name": "record_number", "arguments": {"n": 7}}\n</tool_call>';
	const s = await serve(() => ({ body: { choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }] } }));
	try {
		const r = await testToolCall(s.url, "m");
		assert.equal(r.ok, false);
		assert.equal(r.reason, "no-tool-call");
		assert.equal(
			r.error,
			"The server returned the tool call as plain text instead of parsing it. With llama.cpp, start the server with --jinja (and a chat template that supports tools).",
		);
	} finally {
		await s.close();
	}
});

test("a tool call written as a bare JSON name in the text fails with the --jinja advice", async () => {
	const s = await serve(() => ({
		body: { choices: [{ message: { role: "assistant", content: '{"name": "record_number", "arguments": {"n": 7}}' }, finish_reason: "stop" }] },
	}));
	try {
		const r = await testToolCall(s.url, "m");
		assert.equal(r.reason, "no-tool-call");
		assert.match(r.error ?? "", /--jinja/);
	} finally {
		await s.close();
	}
});

test("a text answer that only mentions the tool by name in a call form gets the --jinja advice too", async () => {
	const s = await serve(() => ({
		body: { choices: [{ message: { role: "assistant", content: "I will call record_number(7) now." }, finish_reason: "stop" }] },
	}));
	try {
		const r = await testToolCall(s.url, "m");
		assert.match(r.error ?? "", /--jinja/);
	} finally {
		await s.close();
	}
});

test("a plain text answer that does not look like a call keeps the plain message", async () => {
	const s = await serve(() => ({ body: { choices: [{ message: { role: "assistant", content: "Seven." }, finish_reason: "stop" }] } }));
	try {
		const r = await testToolCall(s.url, "m");
		assert.equal(r.error, "The model answered in text instead of calling the tool.");
	} finally {
		await s.close();
	}
});

test("a server that is down fails with network", async () => {
	// Take a port, then close it so nothing listens there.
	const s = await serve(() => ({ body: {} }));
	await s.close();
	const r = await testToolCall(s.url, "m", undefined, 2000);
	assert.equal(r.ok, false);
	assert.equal(r.reason, "network");
	assert.match(r.error ?? "", /Nothing is listening/);
});
