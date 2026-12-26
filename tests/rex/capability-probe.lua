-- Execute the installed Actions in one VM and expose a probe after a scripted history.
local config, root, history, operation = arg[1], arg[2], arg[3], arg[4]
local actions, prompts = {}, 0
local clients = {{client_id="fixture-client",version="1",kind="app",connection_state="connected"}}
local unavailable = false
local reply = "answered"
rex = {
  action=function(def) actions[def.name]=def end,
  call=function(method)
    assert(method=="client.list")
    if unavailable then error("fixture list failure") end
    return {clients=clients}
  end,
  json={encode=function() return "{}" end,decode=function(value) return value end},
  exec=function(argv,opts) if argv[1]=="/bin/pwd" then return {ok=true,stdout=opts.cwd.."\n"} end; return {ok=true,stdout={workbench_root=root}} end,
  block={call=function(_,method) if method=="pwd" then return {cwd=root} end; assert(method=="process"); return {} end},
  ui={
    pick=function() error("probe opened a prompt") end,
    input=function()
      prompts=prompts+1
      if reply=="unsupported" then return nil,reply end
      return "fixture answer"
    end
  }
}
package.path=config.."/?.lua;"..package.path
dofile(config.."/init.lua")
local ctx={block_id="fixture-block",session_id="fixture-session",origin="api",client_id="fixture-client"}
local function probe()
  local before=prompts
  local result=actions.forge_ask_pick.run(ctx,{cwd=root,probe=true})
  assert(before==prompts,"probe presented UI")
  return result
end
local function ask()
  return actions.forge_ask_input.run(ctx,{cwd=root,timeout=1,question={question="Fixture question"}})
end
for step in history:gmatch("[^,]+") do
  if step=="answer" or step=="unsupported" then
    reply=step=="answer" and "answered" or step
    assert(ask().status==reply)
  elseif step=="nested" then
    clients[1].info={version="1"}
    clients[1].version=nil
    assert(probe().status=="unverified")
  elseif step=="conflict" then
    clients[1].info={version="nested"}
    assert(probe().status=="unverified")
  elseif step=="nested-change" then
    clients[1].info.version="2"
    probe()
  elseif step=="invalid" then
    clients[1].version=false
    clients[1].info={version="1"}
    probe()
  elseif step=="missing-id" then
    clients[1].client_id=nil
    probe()
  elseif step=="duplicate" then
    clients[2]={client_id=clients[1].client_id,version="1",kind="app",connection_state="connected"}
    probe()
  elseif step=="lost" then
    clients[1].connection_state="lost"
    probe()
  elseif step=="version" then
    clients[1].version="2"
    probe()
  elseif step=="list-fails" then
    unavailable=true
    probe()
    unavailable=false
  elseif step=="mixed" then
    clients[2]={client_id="another-client",version="1",kind="app",connection_state="connected"}
    probe()
  elseif step=="replace" then
    clients[1]={client_id="replacement-client",version="1",kind="app",connection_state="connected"}
    clients[2]=nil
    probe()
  else error("unknown history: "..step) end
end
local outcome
if operation=="probe" then outcome=probe() else outcome=ask() end
local answer=outcome.status=="answered" and ',"answer":{"kind":"text","text":"fixture answer"}' or ''
print('{"status":"'..outcome.status..'","client_unsupported":'..tostring(outcome.client_unsupported==true)..',"client_verified":'..tostring(outcome.client_verified==true)..answer..'}')
