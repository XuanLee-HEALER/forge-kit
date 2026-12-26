-- Runs the installed init.lua with a fully isolated substitute for Rex APIs.
local config, scenarioPath = arg[1], arg[2]
local scenario = dofile(scenarioPath)
package.path = config .. "/?.lua;" .. package.path
local actions, trace, writes, opened = {}, {}, {}, {}
local picks, pendingReads, navigationReads = 0, 0, 0
local context = scenario.ctx or { block_id = "block-one", session_id = "rex-session", origin = "api", client_id = "fixture-client" }
local function encode(v)
  local t = type(v)
  if t == "nil" then return "null" end
  if t == "boolean" or t == "number" then return tostring(v) end
  if t == "string" then
    return '"' .. v:gsub('[%z\1-\31\\"]', function(c)
      if c == '\\' or c == '"' then return '\\' .. c end
      return string.format('\\u%04x', c:byte())
    end) .. '"'
  end
  local entries, n, list = {}, 0, true
  for k, _ in pairs(v) do
    n = n + 1
    if type(k) ~= "number" or k < 1 or k > #v or k % 1 ~= 0 then list = false end
  end
  if list then
    for i = 1, n do entries[i] = encode(v[i]) end
    return '[' .. table.concat(entries, ',') .. ']'
  end
  for k, value in pairs(v) do entries[#entries + 1] = encode(k) .. ':' .. encode(value) end
  return '{' .. table.concat(entries, ',') .. '}'
end
local function event(kind, value)
  trace[#trace + 1] = { kind = kind, value = value }
end
local function changed(name)
  return scenario.failure == name and picks >= 2
end
local function selected(items, title)
  for _, item in ipairs(items) do
    if item.id == title or item.title == title then return item.id end
  end
  error("Expected picker choice absent: " .. title)
end
rex = {
  action = function(def) assert(actions[def.name] == nil); actions[def.name] = def end,
  json = { encode = encode, decode = function(v) return v end },
  call = function(method) assert(method=="client.list"); return {clients={{client_id="fixture-client",version="1",connection_state="connected"}}} end,
  session = { list_blocks = function(params)
    assert(params.session_id == "rex-session")
    if scenario.failure == "unknown-pane" then return {blocks = {}} end
    return {blocks = {{block_id="block-one",window_id="window"}, {block_id="other-block",window_id="window"}}}
  end },
  block = { call = function(_, method, params)
    event(method, params)
    if method == "write" then
      writes[#writes + 1] = { block_id = params.block_id, data = params.data, after_picks = picks }
      if scenario.failure == "unknown-write" then return nil, "unknown delivery" end
      return {ok=true}
    end
    if method == "pwd" and scenario.pwd then return scenario.pwd end
    if method == "process" and scenario.process then return scenario.process end
    if method == "pwd" then return {cwd = (changed("wrong-workbench") or scenario.failure == "wrong-cwd") and "/different-workbench" or scenario.root} end
    if method == "process" then return {child_pid = 123, foreground_pid = 124} end
    if method == "input_mode" then return {mode = "terminal"} end
    error("Unexpected terminal method: " .. method)
  end },
  exec = function(argv, options)
    if argv[1]=="/bin/hostname" then return {ok=true,stdout=scenario.hostname.."\n"} end
    if argv[1]=="/bin/pwd" then
      if scenario.directories and not scenario.directories[options.cwd] then return {ok=false} end
      return {ok=true,stdout=options.cwd.."\n"}
    end
    event("exec", argv)
    if scenario.directories then event("cwd", options.cwd) end
    if argv[1] == "rex" then
      assert(argv[2] == "open" and argv[3] == "--client" and argv[4] == "fixture-client" and #argv == 5)
      opened[#opened+1] = argv[5]
      return {ok = scenario.failure ~= "open-failed"}
    end
    assert(argv[1] == "forge" and argv[2] == "rex")
    local command = argv[3]
    if command == "navigation" and argv[5] == "--root-only" then
      return {ok=true, stdout={workbench_root=scenario.directories and scenario.directories[options.cwd] or options.cwd}}
    end
    if command == "identity" then
      if scenario.failure == "unknown-session" or changed("new-session") then return {ok=false} end
      return {ok=true, stdout={workbench_root=scenario.root,block_id="block-one",session_id="fixture-session",name="fixture-name",window_id="window",rex_session_id="rex-session",observations_sha256=string.rep("a",64),process={pid=124,started="fixture-start",tty="ttys999"}}}
    end
    if command == "pending" then
      pendingReads=pendingReads+1
      if pendingReads > 1 and (scenario.failure == "drift" or scenario.failure == "expired") then
        return {ok=true,stdout=scenario.drift}
      end
      return {ok=true,stdout=scenario.pending}
    end
    if command == "prepare-submit" then
      assert(picks == 2)
      assert(argv[9] == scenario.kind and argv[11] == scenario.id and argv[13] == scenario.operation)
      return {ok=true,stdout={status="prepared",line=scenario.failure == "wrong-line" and "批准 arbitrary\nextra" or scenario.line,token="fixture-token",expires_at=os.time()+(scenario.failure == "prepared-expired" and -1 or 60)}}
    end
    if command == "cancel-submit" then return {ok=true,stdout={status="cancelled"}} end
    if command == "navigation" then
      navigationReads=navigationReads+1
      return {ok=true,stdout=(navigationReads > 1 and scenario.change_navigation) or scenario.navigation}
    end
    error("Unexpected command: " .. command)
  end,
  ui = { pick = function(options)
    for level=2,100 do
      local frame = debug.getinfo(level, 'f')
      if not frame then break end
      if frame.func == pcall or frame.func == xpcall then return nil, 'failed' end
    end
    picks = picks + 1
    event("pick", options)
    assert(#writes == 0)
    if scenario.failure == "cancel" and picks == 2 then return nil,"cancelled" end
    if scenario.failure == "ui-failed" and picks == 2 then error("Synthetic UI failure") end
    if scenario.failure == "cancel-first" then return nil,"cancelled" end
    if scenario.failure == "focus-switch" and picks == 2 then event("focus", "other-block") end
    if scenario.failure == "double-click" and picks == 2 then
      local duplicated = actions[scenario.action].run(context, scenario.args or {cwd=scenario.root})
      event("double-click",duplicated)
    end
    if scenario.failure == "forged-choice" then return "not-a-listed-id" end
    return selected(options.items, scenario.choices[picks])
  end, input = function(options) if scenario.input then event("input",options); return scenario.input end; error("Unexpected text input") end }
}
dofile(config .. "/init.lua")
local names = {}
for name in pairs(actions) do names[#names+1] = name end
table.sort(names)
-- Model the Rex service boundary independently of the action coroutine stack.
local thread = coroutine.create(actions[scenario.action].run)
local ok, result = coroutine.resume(thread, context, scenario.args or {cwd=scenario.root})
if not ok then
  assert(scenario.failure == "ui-failed" and tostring(result):find("Synthetic UI failure", 1, true), tostring(result))
  result = { status = "failed" }
end
local output = {result=result, names=names, trace=trace, writes=writes, opened=opened}
print(encode(output))
