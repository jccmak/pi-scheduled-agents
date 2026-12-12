import { spawn, ChildProcess } from "child_process";
import { StringDecoder } from "string_decoder";
import type { LaunchSpec } from "./runtime";

/** Any record pi writes to stdout (response, session event, or extension UI request). */
export type PiRecord = { type: string; [key: string]: any };

interface Pending {
	resolve: (data: any) => void;
	reject: (err: Error) => void;
	command: string;
	timer?: ReturnType<typeof setTimeout>;
}

/** A request that pi didn't answer within its time limit. The pending entry is dropped. */
export class RpcTimeoutError extends Error {
	constructor(
		readonly command: string,
		readonly timeoutMs: number,
	) {
		super(`pi didn't answer "${command}" within ${Math.round(timeoutMs / 1000)}s.`);
		this.name = "RpcTimeoutError";
	}
}

export type RpcListener = (record: PiRecord) => void;

/**
 * Talks to `pi --mode rpc` over stdin/stdout using pi's JSONL protocol.
 *
 * Framing note: records are split on LF only. Node's `readline` is deliberately
 * not used because it also splits on U+2028/U+2029, which are legal in JSON strings.
 */
export class PiRpcClient {
	private proc: ChildProcess | null = null;
	private buffer = "";
	private decoder = new StringDecoder("utf8");
	private nextId = 1;
	private pending = new Map<string, Pending>();
	private listeners = new Set<RpcListener>();
	private exitListeners = new Set<(code: number | null, stderrTail: string) => void>();
	private stderrTail = "";

	get running(): boolean {
		return this.proc !== null && this.proc.exitCode === null && !this.proc.killed;
	}

	start(spec: LaunchSpec, cwd: string): void {
		if (this.running) throw new Error("pi is already running");
		this.buffer = "";
		this.stderrTail = "";
		this.decoder = new StringDecoder("utf8");

		const proc = spawn(spec.command, spec.args, {
			cwd,
			env: spec.env,
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
			shell: spec.shell ?? false,
		});
		this.proc = proc;

		proc.stdout!.on("data", (chunk: Buffer) => this.onStdout(chunk));
		proc.stderr!.on("data", (chunk: Buffer) => {
			this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-4000);
		});
		proc.on("error", (err) => {
			this.stderrTail += `\n${err.message}`;
			this.handleExit(null);
		});
		proc.on("exit", (code) => this.handleExit(code));
		// Swallow EPIPE if pi dies while we're writing; exit handler reports it.
		proc.stdin!.on("error", () => {});
	}

	private handleExit(code: number | null): void {
		if (!this.proc) return;
		this.proc = null;
		const err = new Error(`pi exited${code !== null ? ` with code ${code}` : ""}`);
		for (const p of this.pending.values()) {
			clearTimeout(p.timer);
			p.reject(err);
		}
		this.pending.clear();
		for (const l of this.exitListeners) l(code, this.stderrTail);
	}

	private onStdout(chunk: Buffer): void {
		this.buffer += this.decoder.write(chunk);
		let nl: number;
		while ((nl = this.buffer.indexOf("\n")) !== -1) {
			let line = this.buffer.slice(0, nl);
			this.buffer = this.buffer.slice(nl + 1);
			if (line.endsWith("\r")) line = line.slice(0, -1);
			if (!line.trim()) continue;
			let record: PiRecord;
			try {
				record = JSON.parse(line);
			} catch {
				console.warn("[pi-copilot] non-JSON stdout line", line);
				continue;
			}
			this.dispatch(record);
		}
	}

	private dispatch(record: PiRecord): void {
		if (record.type === "response" && typeof record.id === "string") {
			const p = this.pending.get(record.id);
			if (p) {
				this.pending.delete(record.id);
				clearTimeout(p.timer);
				if (record.success) p.resolve(record.data);
				else p.reject(new Error(record.error ?? `${p.command} failed`));
				return;
			}
		}
		for (const l of this.listeners) {
			try {
				l(record);
			} catch (e) {
				console.error("[pi-copilot] listener error", e);
			}
		}
	}

	onRecord(listener: RpcListener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	onExit(listener: (code: number | null, stderrTail: string) => void): () => void {
		this.exitListeners.add(listener);
		return () => this.exitListeners.delete(listener);
	}

	/** Write a raw record (used for extension_ui_response, which has no reply). */
	send(record: Record<string, unknown>): void {
		if (!this.running) throw new Error("pi is not running");
		this.proc!.stdin!.write(JSON.stringify(record) + "\n");
	}

	/**
	 * Send a command and resolve with its response `data`. With `timeoutMs`, rejects with
	 * RpcTimeoutError if pi doesn't answer in time, and forgets the request.
	 */
	request<T = any>(type: string, payload: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
		if (!this.running) return Promise.reject(new Error("pi is not running"));
		const id = `obs-${this.nextId++}`;
		return new Promise<T>((resolve, reject) => {
			const entry: Pending = { resolve, reject, command: type };
			if (timeoutMs !== undefined && timeoutMs > 0) {
				entry.timer = setTimeout(() => {
					if (this.pending.get(id) === entry) this.pending.delete(id);
					reject(new RpcTimeoutError(type, timeoutMs));
				}, timeoutMs);
			}
			this.pending.set(id, entry);
			try {
				this.send({ ...payload, id, type });
			} catch (e) {
				clearTimeout(entry.timer);
				this.pending.delete(id);
				reject(e as Error);
			}
		});
	}

	/** Orderly shutdown: close stdin, then kill if pi hasn't exited after a grace period. */
	stop(graceMs = 3000): Promise<void> {
		const proc = this.proc;
		if (!proc) return Promise.resolve();
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				try {
					proc.kill();
				} catch {
					/* already gone */
				}
				resolve();
			}, graceMs);
			proc.once("exit", () => {
				clearTimeout(timer);
				resolve();
			});
			try {
				proc.stdin!.end();
			} catch {
				proc.kill();
			}
		});
	}
}
