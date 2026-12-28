import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import type { Readable, Writable } from "node:stream";
import {
  DeltaMetrics,
  Poe2McpError,
  SimCandidateResult,
  SimChange
} from "./types.js";

export const SUMMARY_TIMEOUT_MS = 15_000;
export const BATCH_SIM_TIMEOUT_MS = 30_000;
export const DEFAULT_IDLE_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_MAX_CALLS = 50;

export interface CalculatedOffense {
  mainSkill: string;
  totalDps: number;
  hitDps?: number;
  critChance?: number;
}

export interface CalculatedDefense {
  life: number;
  energyShield: number;
  evasion?: number;
  armour?: number;
  resistances: Record<string, number>;
}

export interface CalculatedSummary {
  offense: CalculatedOffense;
  defense: CalculatedDefense;
  unparsedModLines: string[];
}

export type LuaWorkerRequest =
  | { id: string; op: "ping" }
  | { id: string; op: "shutdown" }
  | { id: string; op: "eval_build"; xml: string; name?: string };

export interface LuaWorkerResponse {
  id: string;
  ok: boolean;
  result?: {
    offense?: {
      mainSkill?: string;
      totalDps?: number;
      hitDps?: number;
      critChance?: number;
    };
    defense?: {
      life?: number;
      energyShield?: number;
      evasion?: number;
      armour?: number;
      resistances?: Record<string, number>;
    };
    unparsedModLines?: string[];
  };
  error?: string;
}

export interface WorkerProcessLike extends EventEmitter {
  stdin: Writable | null;
  stdout: Readable | null;
  stderr: Readable | null;
  killed?: boolean;
  exitCode?: number | null;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export interface WarmLuaWorkerOptions {
  idleTtlMs?: number;
  maxCalls?: number;
  spawnProcess?: (engineDir: string) => WorkerProcessLike;
}

function escapePowerShellSingleQuoted(value: string): string {
  return value.replace(/'/g, "''");
}

export function buildLuaHostPowerShellScript(engineDir: string): string {
  const escapedDir = escapePowerShellSingleQuoted(engineDir);
  return `$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$engineDir = '${escapedDir}'
[System.IO.Directory]::SetCurrentDirectory($engineDir)

$csharp = @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class LuaHost
{
    public const int LUA_GLOBALSINDEX = -10002;

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool SetDllDirectory(string lpPathName);

    [DllImport("lua51.dll", CallingConvention = CallingConvention.Cdecl)]
    public static extern IntPtr luaL_newstate();

    [DllImport("lua51.dll", CallingConvention = CallingConvention.Cdecl)]
    public static extern void luaL_openlibs(IntPtr L);

    [DllImport("lua51.dll", CallingConvention = CallingConvention.Cdecl)]
    public static extern void lua_close(IntPtr L);

    [DllImport("lua51.dll", CallingConvention = CallingConvention.Cdecl)]
    public static extern int luaL_loadbuffer(IntPtr L, byte[] buff, UIntPtr sz, [MarshalAs(UnmanagedType.LPStr)] string name);

    [DllImport("lua51.dll", CallingConvention = CallingConvention.Cdecl)]
    public static extern int lua_pcall(IntPtr L, int nargs, int nresults, int errfunc);

    [DllImport("lua51.dll", CallingConvention = CallingConvention.Cdecl)]
    public static extern IntPtr lua_tolstring(IntPtr L, int idx, out UIntPtr len);

    [DllImport("lua51.dll", CallingConvention = CallingConvention.Cdecl)]
    public static extern void lua_settop(IntPtr L, int idx);

    [DllImport("lua51.dll", CallingConvention = CallingConvention.Cdecl)]
    public static extern int lua_gettop(IntPtr L);

    [DllImport("lua51.dll", CallingConvention = CallingConvention.Cdecl)]
    public static extern void lua_pushlstring(IntPtr L, byte[] s, UIntPtr len);

    [DllImport("lua51.dll", CallingConvention = CallingConvention.Cdecl)]
    public static extern void lua_setfield(IntPtr L, int idx, [MarshalAs(UnmanagedType.LPStr)] string k);

    [DllImport("lua51.dll", CallingConvention = CallingConvention.Cdecl)]
    public static extern void lua_getfield(IntPtr L, int idx, [MarshalAs(UnmanagedType.LPStr)] string k);

    [DllImport("lua51.dll", CallingConvention = CallingConvention.Cdecl)]
    public static extern int lua_type(IntPtr L, int idx);

    public static string ReadLuaString(IntPtr L, int idx)
    {
        UIntPtr len;
        IntPtr ptr = lua_tolstring(L, idx, out len);
        if (ptr == IntPtr.Zero) return string.Empty;
        int count = checked((int)len.ToUInt32());
        if (count == 0) return string.Empty;
        byte[] buf = new byte[count];
        Marshal.Copy(ptr, buf, 0, count);
        return Encoding.UTF8.GetString(buf);
    }

    public static void PushUtf8String(IntPtr L, string value)
    {
        byte[] bytes = Encoding.UTF8.GetBytes(value ?? string.Empty);
        lua_pushlstring(L, bytes, (UIntPtr)(uint)bytes.Length);
    }

    public static string DoChunk(IntPtr L, string code, string chunkName)
    {
        byte[] bytes = Encoding.UTF8.GetBytes(code);
        int loadStatus = luaL_loadbuffer(L, bytes, (UIntPtr)(uint)bytes.Length, chunkName);
        if (loadStatus != 0)
        {
            string err = ReadLuaString(L, -1);
            lua_settop(L, 0);
            throw new Exception("Lua load error: " + err);
        }
        int callStatus = lua_pcall(L, 0, 1, 0);
        if (callStatus != 0)
        {
            string err = ReadLuaString(L, -1);
            lua_settop(L, 0);
            throw new Exception("Lua runtime error: " + err);
        }
        string result = string.Empty;
        if (lua_gettop(L) >= 1 && lua_type(L, -1) == 4)
        {
            result = ReadLuaString(L, -1);
        }
        lua_settop(L, 0);
        return result;
    }

    public static string EvalBuild(IntPtr L, string xml, string name)
    {
        lua_getfield(L, LUA_GLOBALSINDEX, "__poe2_eval_build");
        PushUtf8String(L, xml);
        PushUtf8String(L, name ?? "Build");
        int callStatus = lua_pcall(L, 2, 1, 0);
        if (callStatus != 0)
        {
            string err = ReadLuaString(L, -1);
            lua_settop(L, 0);
            throw new Exception("Lua eval error: " + err);
        }
        string result = ReadLuaString(L, -1);
        lua_settop(L, 0);
        return result;
    }
}
'@

Add-Type -TypeDefinition $csharp -Language CSharp

if (-not [LuaHost]::SetDllDirectory($engineDir)) {
    throw "Failed to set DLL directory to $engineDir"
}

$L = [LuaHost]::luaL_newstate()
if ($L -eq [IntPtr]::Zero) {
    throw "luaL_newstate failed"
}

try {
    [LuaHost]::luaL_openlibs($L)

    $luaBootstrap = @'
_G.arg = _G.arg or {}
package.path = "./?.lua;./lua/?.lua;./lua/?/init.lua;" .. package.path
package.cpath = "./?.dll;" .. package.cpath
io.read = function() return "" end
print = function() end
os.execute = nil
io.popen = nil
package.loadlib = nil

dofile("HeadlessWrapper.lua")

local function json_escape(s)
  s = tostring(s or "")
  s = s:gsub("\\\\", "\\\\\\\\")
       :gsub('"', '\\\\"')
       :gsub("\\b", "\\\\b")
       :gsub("\\f", "\\\\f")
       :gsub("\\n", "\\\\n")
       :gsub("\\r", "\\\\r")
       :gsub("\\t", "\\\\t")
       :gsub("[%z\\1-\\31]", function(c)
         return string.format("\\\\u%04x", string.byte(c))
       end)
  return '"' .. s .. '"'
end

local function is_array(t)
  local count = 0
  for k, _ in pairs(t) do
    if type(k) ~= "number" or k < 1 or math.floor(k) ~= k then
      return false
    end
    count = count + 1
  end
  return count == #t
end

local function json_encode(v)
  local tv = type(v)
  if v == nil then
    return "null"
  elseif tv == "boolean" then
    return v and "true" or "false"
  elseif tv == "number" then
    if v ~= v or v == math.huge or v == -math.huge then
      return "0"
    end
    return tostring(v)
  elseif tv == "string" then
    return json_escape(v)
  elseif tv == "table" then
    if is_array(v) then
      local parts = {}
      for i = 1, #v do
        parts[i] = json_encode(v[i])
      end
      return "[" .. table.concat(parts, ",") .. "]"
    else
      local parts = {}
      for k, val in pairs(v) do
        if type(k) == "string" and val ~= nil then
          parts[#parts + 1] = json_escape(k) .. ":" .. json_encode(val)
        end
      end
      return "{" .. table.concat(parts, ",") .. "}"
    end
  end
  return "null"
end

local function num_or(v, fallback)
  if type(v) == "number" and v == v and v ~= math.huge and v ~= -math.huge then
    return v
  end
  return fallback
end

local function collect_unparsed_mods()
  local unparsed = {}
  local seen = {}
  local ok, items = pcall(function()
    return build and build.itemsTab and build.itemsTab.items
  end)
  if not ok or type(items) ~= "table" then
    return unparsed
  end
  local function scan_lines(lines)
    if type(lines) ~= "table" then return end
    for _, modLine in ipairs(lines) do
      if type(modLine) == "table" then
        local text = modLine.line
        local modList = modLine.modList
        if type(text) == "string" and text:match("%S") then
          if type(modList) ~= "table" or #modList == 0 then
            if not seen[text] then
              seen[text] = true
              unparsed[#unparsed + 1] = text
            end
          end
        end
      end
    end
  end
  for _, item in pairs(items) do
    if type(item) == "table" then
      scan_lines(item.implicitModLines)
      scan_lines(item.explicitModLines)
    end
  end
  return unparsed
end

local function get_main_skill_name()
  local ok, name = pcall(function()
    if build and build.mainSocketGroup and build.skillsTab and build.skillsTab.socketGroupList then
      local sg = build.skillsTab.socketGroupList[build.mainSocketGroup]
      if sg and sg.displayLabel and sg.displayLabel ~= "" then
        return sg.displayLabel
      end
      if sg and sg.gemList and sg.gemList[1] and sg.gemList[1].nameSpec then
        return sg.gemList[1].nameSpec
      end
    end
    return nil
  end)
  if ok and type(name) == "string" and name ~= "" then
    return name
  end
  return "Default"
end

function _G.__poe2_eval_build(xml, name)
  loadBuildFromXML(xml, name or "Build")
  build.buildFlag = true
  runCallback("OnFrame")
  if build.calcsTab and build.calcsTab.BuildOutput then
    build.calcsTab:BuildOutput()
  end

  local out = (build.calcsTab and build.calcsTab.mainOutput) or {}
  local combinedDps = num_or(out.CombinedDPS, 0)
  local rawTotalDps = num_or(out.TotalDPS, 0)
  local bestDps = math.max(combinedDps, rawTotalDps)
  if bestDps == 0 then
    bestDps = num_or(out.AverageDamage, 0)
  end
  local payload = {
    offense = {
      mainSkill = get_main_skill_name(),
      totalDps = bestDps,
      hitDps = num_or(out.TotalDPS, num_or(out.HitDPS, nil)),
      critChance = num_or(out.CritChance, nil)
    },
    defense = {
      life = num_or(out.Life, 0),
      energyShield = num_or(out.EnergyShield, 0),
      evasion = num_or(out.Evasion, nil),
      armour = num_or(out.Armour, nil),
      resistances = {
        fire = num_or(out.FireResist, 0),
        cold = num_or(out.ColdResist, 0),
        lightning = num_or(out.LightningResist, 0),
        chaos = num_or(out.ChaosResist, 0)
      }
    },
    unparsedModLines = collect_unparsed_mods()
  }
  return json_encode(payload)
end
'@

    [void][LuaHost]::DoChunk($L, $luaBootstrap, "bootstrap.lua")

    while ($true) {
        $line = [Console]::In.ReadLine()
        if ($null -eq $line) { break }
        $trimmed = $line.Trim()
        if ($trimmed.Length -eq 0) { continue }

        $req = $null
        try {
            $req = $trimmed | ConvertFrom-Json
        } catch {
            $errResp = @{ id = ""; ok = $false; error = "Invalid JSON request" } | ConvertTo-Json -Compress
            [Console]::Out.WriteLine($errResp)
            [Console]::Out.Flush()
            continue
        }

        $reqId = if ($null -ne $req.id) { [string]$req.id } else { "" }
        $op = if ($null -ne $req.op) { [string]$req.op } else { "" }

        if ($op -eq "shutdown") {
            $okResp = @{ id = $reqId; ok = $true } | ConvertTo-Json -Compress
            [Console]::Out.WriteLine($okResp)
            [Console]::Out.Flush()
            break
        }

        if ($op -eq "ping") {
            $okResp = @{ id = $reqId; ok = $true } | ConvertTo-Json -Compress
            [Console]::Out.WriteLine($okResp)
            [Console]::Out.Flush()
            continue
        }

        if ($op -eq "eval_build") {
            try {
                $buildName = if ($null -ne $req.name) { [string]$req.name } else { "Build" }
                $resultJson = [LuaHost]::EvalBuild($L, [string]$req.xml, $buildName)
                $escapedId = ($reqId | ConvertTo-Json -Compress)
                [Console]::Out.WriteLine(('{"id":' + $escapedId + ',"ok":true,"result":' + $resultJson + '}'))
                [Console]::Out.Flush()
            } catch {
                $errResp = @{ id = $reqId; ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
                [Console]::Out.WriteLine($errResp)
                [Console]::Out.Flush()
            }
            continue
        }

        $unknownResp = @{ id = $reqId; ok = $false; error = "Unknown op: $op" } | ConvertTo-Json -Compress
        [Console]::Out.WriteLine($unknownResp)
        [Console]::Out.Flush()
    }
} finally {
    [LuaHost]::lua_close($L)
}
`;
}

function defaultSpawnPowerShellHost(engineDir: string): WorkerProcessLike {
  if (process.platform !== "win32") {
    throw new Poe2McpError({
      errorCode: "ERR_ENGINE_NOT_READY",
      message: "Out-of-process PoB2 Lua worker is only supported on Windows.",
      retryable: false
    });
  }
  const script = buildLuaHostPowerShellScript(engineDir);
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return spawn(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
    {
      cwd: engineDir,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    }
  );
}

interface PendingRequest {
  id: string;
  resolve: (resp: LuaWorkerResponse) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class WarmLuaWorker {
  private readonly idleTtlMs: number;
  private readonly maxCalls: number;
  private readonly spawnProcess: (engineDir: string) => WorkerProcessLike;

  private proc: WorkerProcessLike | null = null;
  private activeEngineDir: string | null = null;
  private callCount = 0;
  private nextId = 1;
  private stdoutBuffer = "";
  private pending: PendingRequest | null = null;
  private queue: Promise<void> = Promise.resolve();
  private idleTimer: NodeJS.Timeout | null = null;
  private disposed = false;

  constructor(options: WarmLuaWorkerOptions = {}) {
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    this.maxCalls = options.maxCalls ?? DEFAULT_MAX_CALLS;
    this.spawnProcess = options.spawnProcess ?? defaultSpawnPowerShellHost;
  }

  getStats(): { running: boolean; callCount: number; engineDir: string | null } {
    return {
      running: this.proc !== null,
      callCount: this.callCount,
      engineDir: this.activeEngineDir
    };
  }

  async send(
    engineDir: string,
    payload: { op: "ping" } | { op: "eval_build"; xml: string; name?: string },
    timeoutMs: number = SUMMARY_TIMEOUT_MS
  ): Promise<LuaWorkerResponse> {
    if (this.disposed) {
      throw new Poe2McpError({
        errorCode: "ERR_ENGINE_NOT_READY",
        message: "Lua worker has been disposed.",
        retryable: true
      });
    }

    const run = this.queue.then(() => this.executeSerialized(engineDir, payload, timeoutMs));
    this.queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.clearIdleTimer();
    const current = this.proc;
    const waitForExit =
      current && !current.killed && current.exitCode == null
        ? new Promise<void>((resolve) => {
            let settled = false;
            const done = () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              current.removeListener("exit", done);
              current.removeListener("close", done);
              resolve();
            };
            const timer = setTimeout(done, 3000);
            if (typeof timer.unref === "function") {
              timer.unref();
            }
            current.once("exit", done);
            current.once("close", done);
          })
        : Promise.resolve();
    this.teardownCurrentProcess("Worker disposed");
    if (current && !current.killed && current.exitCode == null) {
      try {
        current.kill();
      } catch {
        // Ignore kill failures during teardown
      }
    }
    await waitForExit;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private resetIdleTimer(): void {
    this.clearIdleTimer();
    if (this.idleTtlMs <= 0 || !this.proc) return;
    this.idleTimer = setTimeout(() => {
      this.killAndReset();
    }, this.idleTtlMs);
    if (typeof this.idleTimer.unref === "function") {
      this.idleTimer.unref();
    }
  }

  private killAndReset(): void {
    this.clearIdleTimer();
    const current = this.proc;
    this.proc = null;
    this.activeEngineDir = null;
    this.callCount = 0;
    this.stdoutBuffer = "";
    if (current && !current.killed && current.exitCode == null) {
      try {
        current.kill();
      } catch {
        // Ignore kill failures
      }
    }
  }

  private teardownCurrentProcess(reason: string): void {
    const activePending = this.pending;
    this.pending = null;
    if (activePending) {
      clearTimeout(activePending.timer);
      activePending.reject(
        new Poe2McpError({
          errorCode: "ERR_WORKER_CRASHED",
          message: reason,
          retryable: true
        })
      );
    }
    this.killAndReset();
  }

  private ensureProcess(engineDir: string): WorkerProcessLike {
    if (this.proc && this.activeEngineDir === engineDir && this.callCount < this.maxCalls) {
      return this.proc;
    }
    if (this.proc) {
      this.killAndReset();
    }

    const child = this.spawnProcess(engineDir);
    this.proc = child;
    this.activeEngineDir = engineDir;
    this.callCount = 0;
    this.stdoutBuffer = "";

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (this.proc !== child) return;
      this.stdoutBuffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      this.drainStdoutLines(child);
    });

    child.on("exit", (code, signal) => {
      if (this.proc !== child) return;
      this.teardownCurrentProcess(
        `Lua worker exited unexpectedly (code=${String(code)}, signal=${String(signal)}).`
      );
    });

    child.on("error", (err) => {
      if (this.proc !== child) return;
      this.teardownCurrentProcess(`Lua worker process error: ${err.message}`);
    });

    return child;
  }

  private drainStdoutLines(child: WorkerProcessLike): void {
    let newlineIdx = this.stdoutBuffer.indexOf("\n");
    while (newlineIdx !== -1) {
      const rawLine = this.stdoutBuffer.slice(0, newlineIdx).replace(/\r$/, "").trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIdx + 1);
      newlineIdx = this.stdoutBuffer.indexOf("\n");

      if (!rawLine || !rawLine.startsWith("{")) {
        continue;
      }

      const active = this.pending;
      if (!active) {
        continue;
      }

      let parsed: LuaWorkerResponse;
      try {
        parsed = JSON.parse(rawLine) as LuaWorkerResponse;
      } catch {
        clearTimeout(active.timer);
        this.pending = null;
        this.killAndReset();
        active.reject(
          new Poe2McpError({
            errorCode: "ERR_WORKER_PROTOCOL",
            message: "Lua worker emitted malformed JSON frame.",
            retryable: true
          })
        );
        return;
      }

      if (parsed.id && parsed.id !== active.id) {
        continue;
      }

      clearTimeout(active.timer);
      this.pending = null;
      this.callCount += 1;
      if (this.callCount >= this.maxCalls) {
        this.killAndReset();
      } else if (this.proc === child) {
        this.resetIdleTimer();
      }
      active.resolve(parsed);
      return;
    }
  }

  private executeSerialized(
    engineDir: string,
    payload: { op: "ping" } | { op: "eval_build"; xml: string; name?: string },
    timeoutMs: number
  ): Promise<LuaWorkerResponse> {
    this.clearIdleTimer();
    const child = this.ensureProcess(engineDir);
    const id = `req_${this.nextId++}`;
    const frame: LuaWorkerRequest = { id, ...payload };

    return new Promise<LuaWorkerResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending?.id !== id) return;
        this.pending = null;
        this.killAndReset();
        reject(
          new Poe2McpError({
            errorCode: "ERR_WORKER_TIMEOUT",
            message: `Lua worker timed out after ${timeoutMs}ms.`,
            retryable: true
          })
        );
      }, timeoutMs);

      this.pending = { id, resolve, reject, timer };

      try {
        if (!child.stdin || child.stdin.destroyed) {
          throw new Error("Worker stdin is closed");
        }
        child.stdin.write(`${JSON.stringify(frame)}\n`, "utf8");
      } catch (err) {
        clearTimeout(timer);
        this.pending = null;
        this.killAndReset();
        reject(
          new Poe2McpError({
            errorCode: "ERR_WORKER_CRASHED",
            message: `Failed to write to Lua worker stdin: ${err instanceof Error ? err.message : String(err)}`,
            retryable: true
          })
        );
      }
    });
  }
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function unescapeXmlText(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function extractGuideItemText(guideXml: string, guideItemId: string): string | null {
  const escapedId = escapeRegex(guideItemId);
  const re = new RegExp(`<Item\\b[^>]*\\bid="${escapedId}"[^>]*>([\\s\\S]*?)</Item>`, "i");
  const match = re.exec(guideXml);
  if (!match) return null;
  return unescapeXmlText(match[1]).trim();
}

export function applyItemSwapToXml(canonicalXml: string, slot: string, rawItemText: string): string {
  let workingXml = canonicalXml;
  let itemsMatch = /<Items\b([^>]*)>([\s\S]*?)<\/Items>/i.exec(workingXml);
  if (!itemsMatch) {
    const selfClosingMatch = /<Items\b([^>]*?)\/>/i.exec(workingXml);
    if (!selfClosingMatch) {
      throw new Poe2McpError({
        errorCode: "ERR_INVALID_XML",
        message: "Cannot swap item: <Items> section is missing from XML.",
        retryable: false
      });
    }
    const expanded = `<Items${selfClosingMatch[1]}></Items>`;
    workingXml =
      workingXml.slice(0, selfClosingMatch.index) +
      expanded +
      workingXml.slice(selfClosingMatch.index + selfClosingMatch[0].length);
    itemsMatch = /<Items\b([^>]*)>([\s\S]*?)<\/Items>/i.exec(workingXml)!;
  }

  const itemsAttrs = itemsMatch[1];
  const activeItemSetMatch = /\bactiveItemSet="([^"]+)"/i.exec(itemsAttrs);
  const activeItemSetId = activeItemSetMatch ? activeItemSetMatch[1] : "1";

  const itemsBody = itemsMatch[2];
  let maxId = 0;
  const idRe = /<Item\b[^>]*\bid="(\d+)"/gi;
  let idMatch: RegExpExecArray | null;
  while ((idMatch = idRe.exec(itemsBody)) !== null) {
    const n = Number(idMatch[1]);
    if (Number.isFinite(n) && n > maxId) maxId = n;
  }
  const newItemId = String(maxId + 1);
  const newItemTag = `\n    <Item id="${newItemId}">${escapeXmlText(rawItemText.trim())}\n    </Item>`;

  const escapedSlot = escapeRegex(slot);
  const slotTagRe = new RegExp(`<Slot\\b([^>]*?)\\bname="${escapedSlot}"([^>]*)/>`, "i");

  interface ItemSetHit {
    index: number;
    length: number;
    attrs: string;
    body: string;
    selfClosing: boolean;
    id: string;
  }
  const itemSets: ItemSetHit[] = [];
  const itemSetRe = /<ItemSet\b([^>]*?)(?:\/>|>([\s\S]*?)<\/ItemSet>)/gi;
  let setMatch: RegExpExecArray | null;
  while ((setMatch = itemSetRe.exec(itemsBody)) !== null) {
    const attrs = setMatch[1] ?? "";
    const idAttr = /\bid="([^"]+)"/i.exec(attrs);
    itemSets.push({
      index: setMatch.index,
      length: setMatch[0].length,
      attrs,
      body: setMatch[2] ?? "",
      selfClosing: setMatch[2] === undefined,
      id: idAttr ? idAttr[1] : ""
    });
  }

  let updatedItemsBody = itemsBody;
  const targetSet = itemSets.find((s) => s.id === activeItemSetId) ?? itemSets[0];
  if (targetSet) {
    let updatedSet: string;
    if (targetSet.selfClosing) {
      updatedSet = `<ItemSet${targetSet.attrs}>\n      <Slot name="${escapeXmlAttr(slot)}" itemId="${newItemId}"/>\n    </ItemSet>`;
    } else {
      const updatedSetBody = slotTagRe.test(targetSet.body)
        ? targetSet.body.replace(slotTagRe, `<Slot name="${escapeXmlAttr(slot)}" itemId="${newItemId}"/>`)
        : `${targetSet.body}\n      <Slot name="${escapeXmlAttr(slot)}" itemId="${newItemId}"/>`;
      updatedSet = `<ItemSet${targetSet.attrs}>${updatedSetBody}</ItemSet>`;
    }
    updatedItemsBody =
      updatedItemsBody.slice(0, targetSet.index) +
      updatedSet +
      updatedItemsBody.slice(targetSet.index + targetSet.length);
  } else {
    updatedItemsBody += `\n    <ItemSet id="${escapeXmlAttr(activeItemSetId)}">\n      <Slot name="${escapeXmlAttr(slot)}" itemId="${newItemId}"/>\n    </ItemSet>`;
  }

  const insertBeforeSetIdx = updatedItemsBody.search(/<ItemSet\b/i);
  if (insertBeforeSetIdx !== -1) {
    updatedItemsBody =
      updatedItemsBody.slice(0, insertBeforeSetIdx) +
      newItemTag +
      "\n    " +
      updatedItemsBody.slice(insertBeforeSetIdx);
  } else {
    updatedItemsBody += newItemTag;
  }

  const updatedItemsSection = `<Items${itemsAttrs}>${updatedItemsBody}</Items>`;
  return (
    workingXml.slice(0, itemsMatch.index) +
    updatedItemsSection +
    workingXml.slice(itemsMatch.index + itemsMatch[0].length)
  );
}

export function applyPassiveDeltaToXml(
  canonicalXml: string,
  addNodeIds: number[] = [],
  removeNodeIds: number[] = []
): string {
  const specRe = /<Spec\b([^>]*?)\bnodes="([^"]*)"([^>]*?)\/>/i;
  const specMatch = specRe.exec(canonicalXml);
  if (!specMatch) {
    const openSpecRe = /<Spec\b([^>]*?)\bnodes="([^"]*)"([^>]*?)>/i;
    const openMatch = openSpecRe.exec(canonicalXml);
    if (!openMatch) {
      throw new Poe2McpError({
        errorCode: "ERR_INVALID_XML",
        message: "Cannot apply passive delta: <Spec nodes=\"...\"> is missing from XML.",
        retryable: false
      });
    }
    const nextNodes = mutateNodeList(openMatch[2], addNodeIds, removeNodeIds);
    return (
      canonicalXml.slice(0, openMatch.index) +
      `<Spec${openMatch[1]}nodes="${nextNodes}"${openMatch[3]}>` +
      canonicalXml.slice(openMatch.index + openMatch[0].length)
    );
  }

  const nextNodes = mutateNodeList(specMatch[2], addNodeIds, removeNodeIds);
  return (
    canonicalXml.slice(0, specMatch.index) +
    `<Spec${specMatch[1]}nodes="${nextNodes}"${specMatch[3]}/>` +
    canonicalXml.slice(specMatch.index + specMatch[0].length)
  );
}

function mutateNodeList(existingNodesStr: string, addNodeIds: number[], removeNodeIds: number[]): string {
  const removeSet = new Set(removeNodeIds.map((n) => String(n)));
  const ordered: string[] = [];
  const seen = new Set<string>();

  for (const raw of existingNodesStr.split(",")) {
    const id = raw.trim();
    if (!id || removeSet.has(id) || seen.has(id)) continue;
    seen.add(id);
    ordered.push(id);
  }

  for (const addId of addNodeIds) {
    const id = String(addId);
    if (!removeSet.has(id) && !seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  }

  return ordered.join(",");
}

function parseConfigInputsMap(xml: string): Map<string, string> {
  const map = new Map<string, string>();
  const configMatch = /<Config\b[^>]*>([\s\S]*?)<\/Config>/i.exec(xml);
  if (!configMatch) return map;
  const inputRe = /<Input\b([^>]*?)\/>/gi;
  let m: RegExpExecArray | null;
  while ((m = inputRe.exec(configMatch[1])) !== null) {
    const attrs = m[1];
    const nameMatch = /\bname="([^"]+)"/i.exec(attrs);
    if (!nameMatch) continue;
    map.set(nameMatch[1], `<Input${attrs}/>`);
  }
  return map;
}

function extractActiveSkillsInfo(xml: string): {
  mainSocketGroup: number;
  mainSkillName: string | null;
  enabledGems: string[];
} {
  const buildMsgMatch = /<Build\b[^>]*\bmainSocketGroup="(\d+)"/i.exec(xml);
  const mainSocketGroup = buildMsgMatch ? Math.max(1, Number(buildMsgMatch[1])) : 1;

  const skillsMatch = /<Skills\b([^>]*)>([\s\S]*?)<\/Skills>/i.exec(xml);
  if (!skillsMatch) {
    return { mainSocketGroup, mainSkillName: null, enabledGems: [] };
  }

  const activeSetMatch = /\bactiveSkillSet="([^"]+)"/i.exec(skillsMatch[1] ?? "");
  const activeSetId = activeSetMatch ? activeSetMatch[1] : "";
  const skillsBody = skillsMatch[2] ?? "";

  const skillSets: Array<{ id: string; body: string }> = [];
  const skillSetRe = /<SkillSet\b([^>]*?)(?:\/>|>([\s\S]*?)<\/SkillSet>)/gi;
  let ssMatch: RegExpExecArray | null;
  while ((ssMatch = skillSetRe.exec(skillsBody)) !== null) {
    const idMatch = /\bid="([^"]+)"/i.exec(ssMatch[1] ?? "");
    skillSets.push({ id: idMatch ? idMatch[1] : "", body: ssMatch[2] ?? "" });
  }

  const scopeBody =
    skillSets.length > 0
      ? (skillSets.find((s) => activeSetId && s.id === activeSetId) ?? skillSets[0]).body
      : skillsBody;

  const skillGroups: Array<{ enabled: boolean; gems: string[] }> = [];
  const skillRe = /<Skill\b([^>]*?)(?:\/>|>([\s\S]*?)<\/Skill>)/gi;
  let skMatch: RegExpExecArray | null;
  while ((skMatch = skillRe.exec(scopeBody)) !== null) {
    const skAttrs = skMatch[1] ?? "";
    const enabledAttr = /\benabled="([^"]+)"/i.exec(skAttrs);
    const enabled = enabledAttr ? enabledAttr[1].toLowerCase() !== "false" : true;
    const skBody = skMatch[2] ?? "";

    const gems: string[] = [];
    const gemRe = /<Gem\b([^>]*?)(?:\/>|>[\s\S]*?<\/Gem>)/gi;
    let gemMatch: RegExpExecArray | null;
    while ((gemMatch = gemRe.exec(skBody)) !== null) {
      const gAttrs = gemMatch[1] ?? "";
      const gEnabledAttr = /\benabled="([^"]+)"/i.exec(gAttrs);
      const gEnabled = gEnabledAttr ? gEnabledAttr[1].toLowerCase() !== "false" : true;
      if (!gEnabled) continue;
      const nameMatch = /\bnameSpec="([^"]+)"/i.exec(gAttrs);
      if (nameMatch?.[1]) {
        gems.push(nameMatch[1].trim());
      }
    }
    skillGroups.push({ enabled, gems });
  }

  const targetGroup = skillGroups[mainSocketGroup - 1];
  const mainGroup =
    targetGroup && targetGroup.enabled && targetGroup.gems.length > 0
      ? targetGroup
      : skillGroups.find((g) => g.enabled && g.gems.length > 0);
  const mainSkillName = mainGroup?.gems[0] ?? null;

  const enabledGems: string[] = [];
  const seen = new Set<string>();
  for (const g of skillGroups) {
    if (!g.enabled) continue;
    for (const gem of g.gems) {
      if (!seen.has(gem)) {
        seen.add(gem);
        enabledGems.push(gem);
      }
    }
  }

  return { mainSocketGroup, mainSkillName, enabledGems };
}

export function extractConfigComparison(
  characterXml: string,
  guideXml: string
): { hasDivergence: boolean; mergedXml: string; unmetPrerequisites: string[] } {
  const charInputs = parseConfigInputsMap(characterXml);
  const guideInputs = parseConfigInputsMap(guideXml);
  const unmetPrerequisites: string[] = [];
  let hasConfigDivergence = false;

  for (const [name, guideTag] of guideInputs.entries()) {
    const charTag = charInputs.get(name);
    if (charTag !== guideTag) {
      unmetPrerequisites.push(name);
      hasConfigDivergence = true;
    }
  }

  const charSkills = extractActiveSkillsInfo(characterXml);
  const guideSkills = extractActiveSkillsInfo(guideXml);
  let hasSkillDivergence = false;

  if (guideSkills.enabledGems.length > 0) {
    if (guideSkills.mainSkillName && guideSkills.mainSkillName !== charSkills.mainSkillName) {
      unmetPrerequisites.push(`skill:${guideSkills.mainSkillName}`);
      hasSkillDivergence = true;
    }
    const charGemSet = new Set(charSkills.enabledGems);
    for (const gem of guideSkills.enabledGems) {
      if (gem !== guideSkills.mainSkillName && !charGemSet.has(gem)) {
        unmetPrerequisites.push(`gem:${gem}`);
        hasSkillDivergence = true;
      }
    }
  }

  if (!hasConfigDivergence && !hasSkillDivergence) {
    return { hasDivergence: false, mergedXml: characterXml, unmetPrerequisites: [] };
  }

  let mergedXml = characterXml;
  if (hasConfigDivergence) {
    const guideConfigMatch = /<Config\b[^>]*>[\s\S]*?<\/Config>/i.exec(guideXml);
    if (guideConfigMatch) {
      const charConfigRe = /<Config\b[^>]*>[\s\S]*?<\/Config>|<Config\b[^>]*\/>/i;
      if (charConfigRe.test(mergedXml)) {
        mergedXml = mergedXml.replace(charConfigRe, guideConfigMatch[0]);
      } else {
        mergedXml = mergedXml.replace(/<\/PathOfBuilding2>/i, `${guideConfigMatch[0]}\n</PathOfBuilding2>`);
      }
    }
  }

  if (hasSkillDivergence) {
    const guideSkillsMatch = /<Skills\b[^>]*>[\s\S]*?<\/Skills>|<Skills\b[^>]*\/>/i.exec(guideXml);
    if (guideSkillsMatch) {
      const charSkillsRe = /<Skills\b[^>]*>[\s\S]*?<\/Skills>|<Skills\b[^>]*\/>/i;
      if (charSkillsRe.test(mergedXml)) {
        mergedXml = mergedXml.replace(charSkillsRe, guideSkillsMatch[0]);
      } else {
        mergedXml = mergedXml.replace(/<\/PathOfBuilding2>/i, `${guideSkillsMatch[0]}\n</PathOfBuilding2>`);
      }
      const msgVal = String(guideSkills.mainSocketGroup);
      mergedXml = mergedXml.replace(/<Build\b([^>]*?)(\/?>)/i, (full, attrs: string, close: string) => {
        if (/\bmainSocketGroup="[^"]*"/i.test(attrs)) {
          return `<Build${attrs.replace(/\bmainSocketGroup="[^"]*"/i, `mainSocketGroup="${msgVal}"`)}${close}`;
        }
        return `<Build${attrs} mainSocketGroup="${msgVal}"${close}`;
      });
    }
  }

  return {
    hasDivergence: true,
    mergedXml,
    unmetPrerequisites
  };
}

export function computeDeltaMetrics(base: CalculatedSummary, candidate: CalculatedSummary): DeltaMetrics {
  const baseDps = base.offense.totalDps;
  const candDps = candidate.offense.totalDps;
  const totalDpsDelta = candDps - baseDps;
  const totalDpsPercent = baseDps !== 0 ? (totalDpsDelta / baseDps) * 100 : 0;

  const resistanceDeltas: Record<string, number> = {};
  const allResKeys = new Set([
    ...Object.keys(base.defense.resistances),
    ...Object.keys(candidate.defense.resistances)
  ]);
  for (const key of allResKeys) {
    resistanceDeltas[key] = (candidate.defense.resistances[key] ?? 0) - (base.defense.resistances[key] ?? 0);
  }

  return {
    lifeDelta: candidate.defense.life - base.defense.life,
    energyShieldDelta: candidate.defense.energyShield - base.defense.energyShield,
    totalDpsDelta,
    totalDpsPercent,
    resistanceDeltas
  };
}

function normalizeSummaryResponse(resp: LuaWorkerResponse): CalculatedSummary {
  if (!resp.ok || !resp.result) {
    throw new Poe2McpError({
      errorCode: "ERR_WORKER_EVAL_FAILED",
      message: resp.error ?? "Lua worker failed to evaluate build.",
      retryable: true
    });
  }
  const off = resp.result.offense ?? {};
  const def = resp.result.defense ?? {};
  return {
    offense: {
      mainSkill: off.mainSkill ?? "Default",
      totalDps: Number(off.totalDps ?? 0),
      ...(off.hitDps !== undefined ? { hitDps: Number(off.hitDps) } : {}),
      ...(off.critChance !== undefined ? { critChance: Number(off.critChance) } : {})
    },
    defense: {
      life: Number(def.life ?? 0),
      energyShield: Number(def.energyShield ?? 0),
      ...(def.evasion !== undefined ? { evasion: Number(def.evasion) } : {}),
      ...(def.armour !== undefined ? { armour: Number(def.armour) } : {}),
      resistances: def.resistances ?? {}
    },
    unparsedModLines: Array.isArray(resp.result.unparsedModLines) ? resp.result.unparsedModLines : []
  };
}

export async function getCalculatedSummary(
  worker: WarmLuaWorker,
  engineDir: string,
  canonicalXml: string,
  timeoutMs: number = SUMMARY_TIMEOUT_MS
): Promise<CalculatedSummary> {
  const resp = await worker.send(engineDir, { op: "eval_build", xml: canonicalXml, name: "Summary" }, timeoutMs);
  return normalizeSummaryResponse(resp);
}

function remainingBudgetMs(deadline: number): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    throw new Poe2McpError({
      errorCode: "ERR_WORKER_TIMEOUT",
      message: `Batch simulation exceeded ${BATCH_SIM_TIMEOUT_MS}ms budget.`,
      retryable: true
    });
  }
  return remaining;
}

function buildCandidateXml(baseXml: string, change: SimChange, guideXml?: string): string {
  if (change.kind === "item_swap") {
    let rawItemText: string | null = null;
    if ("rawItemText" in change.source) {
      rawItemText = change.source.rawItemText;
    } else if ("guideItemId" in change.source) {
      if (!guideXml) {
        throw new Poe2McpError({
          errorCode: "ERR_GUIDE_UNSUPPORTED",
          message: `Cannot resolve guideItemId "${change.source.guideItemId}" without an attached PoB-backed guide.`,
          retryable: false
        });
      }
      rawItemText = extractGuideItemText(guideXml, change.source.guideItemId);
      if (!rawItemText) {
        throw new Poe2McpError({
          errorCode: "ERR_INVALID_INPUT",
          message: `Guide item "${change.source.guideItemId}" was not found in guide XML.`,
          retryable: false
        });
      }
    } else {
      throw new Poe2McpError({
        errorCode: "ERR_INVALID_INPUT",
        message: "Unsupported item_swap source (clipboard is not yet implemented).",
        retryable: false
      });
    }
    return applyItemSwapToXml(baseXml, change.slot, rawItemText);
  }

  if (change.kind === "passive_delta") {
    return applyPassiveDeltaToXml(baseXml, change.addNodeIds ?? [], change.removeNodeIds ?? []);
  }

  throw new Poe2McpError({
    errorCode: "ERR_INVALID_INPUT",
    message: `Unsupported simulation change kind "${change.kind}" (not yet implemented).`,
    retryable: false
  });
}

export async function simulateBatchChanges(
  worker: WarmLuaWorker,
  engineDir: string,
  canonicalXml: string,
  changes: SimChange[],
  guideXml?: string
): Promise<SimCandidateResult[]> {
  if (changes.length === 0) return [];

  const deadline = Date.now() + BATCH_SIM_TIMEOUT_MS;
  const baseSummary = await getCalculatedSummary(worker, engineDir, canonicalXml, remainingBudgetMs(deadline));

  const configComparison = guideXml ? extractConfigComparison(canonicalXml, guideXml) : null;
  let guideBaseSummary: CalculatedSummary | null = null;
  if (configComparison?.hasDivergence) {
    guideBaseSummary = await getCalculatedSummary(
      worker,
      engineDir,
      configComparison.mergedXml,
      remainingBudgetMs(deadline)
    );
  }

  const results: SimCandidateResult[] = [];
  for (const change of changes) {
    let candidateCurrentXml: string;
    try {
      candidateCurrentXml = buildCandidateXml(canonicalXml, change, guideXml);
    } catch (err) {
      results.push({
        candidateId: change.candidateId,
        error: err instanceof Error ? err.message : String(err),
        assumptions: [],
        unparsedModLines: [],
        warnings: []
      });
      continue;
    }

    let candidateCurrentSummary: CalculatedSummary;
    try {
      candidateCurrentSummary = await getCalculatedSummary(
        worker,
        engineDir,
        candidateCurrentXml,
        remainingBudgetMs(deadline)
      );
    } catch (err) {
      if (err instanceof Poe2McpError && err.envelope.errorCode === "ERR_WORKER_EVAL_FAILED") {
        results.push({
          candidateId: change.candidateId,
          error: err.message,
          assumptions: [],
          unparsedModLines: [],
          warnings: []
        });
        continue;
      }
      throw err;
    }
    const currentConfigDelta = computeDeltaMetrics(baseSummary, candidateCurrentSummary);

    const unparsedSet = new Set<string>(candidateCurrentSummary.unparsedModLines);
    const warnings: string[] = [];
    const assumptions: string[] = ["Evaluated under character active config"];

    let guideAlignedConfigDelta: SimCandidateResult["guideAlignedConfigDelta"];
    if (configComparison?.hasDivergence && guideBaseSummary) {
      const candidateGuideXml = buildCandidateXml(configComparison.mergedXml, change, guideXml);
      let candidateGuideSummary: CalculatedSummary;
      try {
        candidateGuideSummary = await getCalculatedSummary(
          worker,
          engineDir,
          candidateGuideXml,
          remainingBudgetMs(deadline)
        );
      } catch (err) {
        if (err instanceof Poe2McpError && err.envelope.errorCode === "ERR_WORKER_EVAL_FAILED") {
          results.push({
            candidateId: change.candidateId,
            error: err.message,
            currentConfigDelta,
            assumptions,
            unparsedModLines: Array.from(unparsedSet),
            warnings
          });
          continue;
        }
        throw err;
      }
      for (const line of candidateGuideSummary.unparsedModLines) {
        unparsedSet.add(line);
      }
      guideAlignedConfigDelta = {
        delta: computeDeltaMetrics(guideBaseSummary, candidateGuideSummary),
        unmetPrerequisites: configComparison.unmetPrerequisites
      };
      assumptions.push("Evaluated dual scenario under attached guide config");
      warnings.push(
        `Character config differs from guide config on: ${configComparison.unmetPrerequisites.join(", ")}`
      );
    }

    const unparsedModLines = Array.from(unparsedSet);
    if (unparsedModLines.length > 0) {
      warnings.push(`PoB2 ignored ${unparsedModLines.length} unparsed mod line(s).`);
    }

    results.push({
      candidateId: change.candidateId,
      currentConfigDelta,
      ...(guideAlignedConfigDelta ? { guideAlignedConfigDelta } : {}),
      assumptions,
      unparsedModLines,
      warnings
    });
  }

  return results;
}
