-- Execute the installed approval Action up to the real identity command boundary.
-- Object nulls are absent after Rex's Lua decoding; array nulls retain a slot.
local config, root, pid, child = arg[1], arg[2], tonumber(arg[3]), tonumber(arg[4])
local actions, captured = {}, nil
local null = {}
local function encode(value)
  if value == null then return "null" end
  local kind = type(value)
  if kind == "string" then
    return '"' .. value:gsub('[%z\1-\31\\"]', function(c)
      if c == "\\" or c == '"' then return "\\" .. c end
      return string.format("\\u%04x", c:byte())
    end) .. '"'
  elseif kind == "number" or kind == "boolean" then return tostring(value)
  elseif kind ~= "table" then error("Unexpected JSON value") end
  local items = {}
  if #value > 0 then
    for i = 1, #value do items[i] = encode(value[i]) end
    return "[" .. table.concat(items, ",") .. "]"
  end
  for key, item in pairs(value) do
    items[#items+1] = encode(key) .. ":" .. encode(item)
  end
  return "{" .. table.concat(items, ",") .. "}"
end
rex = {
  action = function(def) actions[def.name] = def end,
  json = {encode=encode, decode=function(value) return value end},
  block = {call=function(_, method, params)
    assert(params.block_id == "fixture-block")
    if method == "pwd" then return {cwd=root} end
    if method == "process" then
      return {child={pid=child},foreground={pid=pid},
        details={status="fixture"},sequence={1,null,2}}
    end
    if method == "input_mode" then return {mode="terminal"} end
    error("Unexpected terminal operation: "..method)
  end},
  session = {list_blocks=function(params)
    assert(params.session_id == "fixture-rex-session")
    return {blocks={{block_id="fixture-block",window_id="fixture-window"}}}
  end},
  exec = function(argv, options)
    if argv[1] == "/bin/pwd" then
      assert(argv[2]=="-P" and options.cwd==root)
      return {ok=true,stdout=root.."\n"}
    end
    assert(options.cwd==root and argv[1]=="forge" and argv[2]=="rex")
    if argv[3]=="navigation" then
      assert(argv[4]=="--json" and argv[5]=="--root-only")
      return {ok=true,stdout={workbench_root=root}}
    end
    assert(argv[3]=="identity" and argv[4]=="--block" and argv[5]=="fixture-block" and argv[6]=="--observations")
    assert(not captured)
    captured={argv=argv,cwd=options.cwd}
    -- Stop at identity: TypeScript replays the captured argv against the real CLI.
    return {ok=false}
  end,
  ui = {
    pick=function() error("Identity collection must not present UI") end,
    input=function() error("Identity collection must not present UI") end,
  },
}
package.path=config.."/?.lua;"..package.path
dofile(config.."/init.lua")
local outcome=actions.forge_approve.run({block_id="fixture-block",session_id="fixture-rex-session",origin="palette"},{cwd=root})
assert(outcome.status=="failed" and captured,"Approval did not reach identity collection")
print(encode(captured))
