-- Test only: execute the installed init.lua with the Rex API replaced by deterministic UI callbacks.
local config, events, action_name, input_path = arg[1], arg[2], arg[3], arg[4]
local input = dofile(input_path)
local actions = {}
local function encode(v)
  if type(v) == 'string' then
    return '"' .. v:gsub('\\', '\\\\'):gsub('"', '\\"'):gsub('\n', '\\n'):gsub('\r', '\\r') .. '"'
  elseif type(v) == 'number' or type(v) == 'boolean' then return tostring(v)
  elseif type(v) ~= 'table' then return 'null' end
  local items = {}
  if #v > 0 then
    for _, value in ipairs(v) do table.insert(items, encode(value)) end
    return '[' .. table.concat(items, ',') .. ']'
  end
  for key, value in pairs(v) do table.insert(items, encode(key) .. ':' .. encode(value)) end
  return '{' .. table.concat(items, ',') .. '}'
end
local function ui(kind, opts)
  for level = 2, 100 do
    local frame = debug.getinfo(level, 'f')
    if not frame then break end
    if frame.func == pcall or frame.func == xpcall then return nil, 'failed' end
  end
  local file = assert(io.open(events, 'a'))
  file:write(encode({kind=kind, options=opts}), '\n')
  file:close()
  if input.reply.error then error('simulated UI failure') end
  if input.reply.status then return nil, input.reply.status, 'fixture diagnostic' end
  return input.reply.value
end
rex = {
  action = function(def)
    assert(actions[def.name] == nil, 'duplicate action ' .. def.name)
    actions[def.name] = def
  end,
  call = function(method)
    assert(method == "client.list")
    return {clients={{connection_state="connected",version="1.0.1",client_id="fixture-client",kind="app"}}}
  end,
  ui = { pick = function(opts) return ui('pick', opts) end,
         input = function(opts) return ui('input', opts) end },
  block = { call = function(_,method) if method=="pwd" then return {cwd=input.args.cwd} end; assert(method=="process"); return {} end },
  exec = function(argv,opts) if argv[1]=="/bin/pwd" then return {ok=true,stdout=opts.cwd.."\n"} end; return {ok=true, stdout=encode({workbench_root=input.args.cwd})} end,
  json = { encode=encode, decode=function() return {workbench_root=input.args.cwd} end },
}
package.path = config .. '/?.lua;' .. package.path
assert(loadfile(config .. '/init.lua'))()
if action_name == 'list' then
  local names = {}
  for name, _ in pairs(actions) do table.insert(names, name) end
  table.sort(names)
  print(encode(names))
else
  assert(actions[action_name], 'missing action ' .. action_name)
  local ctx={block_id=input.block or 'fixture-pane', session_id=input.session or 'fixture-session', origin='api', client_id='fixture-client'}
  if input.cli then ctx.origin='cli'; ctx.block_id=input.block end
  if input.verified and input.args.probe then
    input.reply={value='fixture answer'}
    assert(actions.forge_ask_input.run(ctx,{cwd=input.args.cwd,timeout=1,question={question='Establish client capability'}}).status=='answered')
  end
  print(encode(actions[action_name].run(ctx, input.args)))
end
