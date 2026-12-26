-- Isolated, persistent Lua VM representing repeated Actions on one Rex service.
local config, root, mode = arg[1], arg[2], arg[3]
local actions, prompts = {}, 0
local clients = {{client_id="old-client", version="fixture-old", kind="app", connection_state="connected"}}
local reply = "unsupported"
rex = {
  action = function(def) actions[def.name] = def end,
  call = function(method)
    assert(method == "client.list")
    return {clients=clients}
  end,
  json = {encode=function() return "{}" end, decode=function(v) return v end},
  exec = function(argv,opts)
    if argv[1]=="/bin/pwd" then return {ok=true,stdout=opts.cwd.."\n"} end
    if mode == "no-forge" then return {ok=false} end
    return {ok=true, stdout={workbench_root=root}}
  end,
  block = {call=function(_,method) if method=="pwd" then return {cwd=root} end; assert(method=="process"); return {} end},
  ui = {
    pick=function()
      prompts = prompts + 1
      if reply=="unsupported" then return nil, reply end
      return "choice"
    end,
    input=function()
      prompts = prompts + 1
      if reply=="unsupported" then return nil, reply end
      return "fixture answer"
    end
  }
}
package.path = config .. "/?.lua;" .. package.path
dofile(config .. "/init.lua")
local ctx = {block_id="fixture-block", session_id="fixture-session", origin="api", client_id="old-client"}
local function probe()
  return actions.forge_ask_pick.run(ctx, {cwd=root, probe=true})
end
local function ask()
  return actions.forge_ask_input.run(ctx, {cwd=root, timeout=1, question={question="Fixture question"}})
end
local outcome
if mode=="no-forge" then
  outcome=probe()
  assert(outcome.status=="failed")
  assert(prompts==0)
else
  assert(probe().status=="unverified", "new roster was not probed")
  assert(ask().status=="unsupported", "actual unsupported result was lost")
  outcome=probe()
  assert(outcome.status=="unsupported", "same unsupported roster still marked available")
  assert(prompts==1, "probe presented UI")
  if mode=="mixed" then
    local old_client=clients[1]
    clients[1]={client_id="new-client",version="fixture-new",kind="app",connection_state="connected"}
    reply="answered"
    assert(probe().status=="unverified", "client roster change did not recover")
    assert(ask().status=="answered")
    clients[2]=old_client
    outcome=probe()
    assert(outcome.status=="available")
    assert(prompts==2)
  end
end
-- Diagnostics in this fixture are fixed printable strings.
print('{"status":"' .. outcome.status .. '","detail":"' .. (outcome.detail or "") .. '","client_unsupported":' .. tostring(outcome.client_unsupported == true) .. ',"client_verified":' .. tostring(outcome.client_verified == true) .. '}')
