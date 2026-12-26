-- Simulate the published Rex prohibition on Custom UI under protected Lua calls.
local config, root, mode = arg[1], arg[2], arg[3]
local actions, calls = {}, 0
local connected = mode ~= "disconnected"
local ui_failure = false
local task = { task_id="fixture-task", title="Fixture", status="OPEN", endpoint="local",
  resources={{label="Scope",target=root.."/scope.md"}}}
local function interactive()
  for level=2,100 do
    local frame = debug.getinfo(level, "f")
    if not frame then break end
    if frame.func == pcall or frame.func == xpcall then return false end
  end
  calls=calls+1
  return true
end
rex = {
  action=function(def) actions[def.name]=def end,
  call=function(method, params)
    assert(method=="client.list")
    return {clients=connected and {{connection_state="connected",version="1.0.1",client_id="fixture-client",kind="app"}} or {}}
  end,
  json={encode=function() return "{}" end,decode=function(value) return value end},
  exec=function(argv,opts)
    if argv[1]=="/bin/pwd" then return {ok=true,stdout=opts.cwd.."\n"} end
    if argv[1]=="rex" then return {ok=true} end
    if mode=="no-forge" then return {ok=false} end
    local command=argv[3]
    if command=="navigation" then
      return {ok=true,stdout={workbench_root=root,tasks={task},parents={task}}}
    end
    if command=="identity" then
      return {ok=true,stdout={workbench_root=root,block_id="fixture-block",session_id="fixture-session",
          name="fixture",process={pid=124,tty="ttys999",started="fixture-start"}}}
    end
    if command=="pending" then
      return {ok=true,stdout={workbench_root=root,revocable={},pending={{
        id="fixture-task",kind="spec",status="PENDING",actions={"approve"},fingerprint="fixture"
      }}}}
    end
    error("Unexpected command "..command)
  end,
  session={list_blocks=function() return {blocks={{block_id="fixture-block",window_id="fixture-window"}}} end},
  block={call=function(_,method,params)
    if method=="pwd" then return {cwd=root} end
    if method=="process" then return {child_pid=123,foreground_pid=124} end
    if method=="input_mode" then return {mode="terminal"} end
    error("Unexpected terminal operation "..method)
  end},
  ui={
    pick=function(opts)
      if not interactive() then return nil,"failed" end
      if opts.items[1].id=="confirm" then return "cancel" end
      return opts.items[1].id
    end,
    input=function()
      if not interactive() then return nil,"failed" end
      if ui_failure then error("synthetic UI exception") end
      return "fixture answer"
    end
  }
}
package.path=config.."/?.lua;"..package.path
dofile(config.."/init.lua")
local ctx={block_id="fixture-block",session_id="fixture-session",origin="api",client_id="fixture-client"}
local function run(name,args)
  return actions[name].run(ctx,args or {cwd=root})
end
if mode=="modal" then
  local question={question="Pick an answer",options={{id="one",label="One"}}}
  assert(run("forge_ask_pick",{cwd=root,question=question,timeout=1}).status=="answered")
  assert(run("forge_ask_input",{cwd=root,question={question="Answer here"},timeout=1}).status=="answered")
  assert(run("forge_approve").status=="cancelled")
  assert(run("forge_task_status").status=="opened")
  assert(run("forge_select_parent").status=="answered")
  assert(calls==7, tostring(calls))
  ui_failure=true
  local interrupted=coroutine.create(actions.forge_ask_input.run)
  local ok, failure=coroutine.resume(interrupted,ctx,{cwd=root,question={question="Answer here"},timeout=1})
  assert(not ok and tostring(failure):find("synthetic UI exception",1,true))
  interrupted=nil
  ui_failure=false
  assert(run("forge_ask_input",{cwd=root,question={question="Try again"},timeout=1}).status=="answered")
  print("modal-ok")
else
  if mode=="connected" then
    assert(run("forge_ask_input",{cwd=root,question={question="Establish client capability"},timeout=1}).status=="answered")
  end
  local before=calls
  local outcome=run("forge_ask_pick",{probe=true,cwd=root})
  assert(calls==before,"probe displayed UI")
  print('{"status":"'..outcome.status..'","client_verified":'..tostring(outcome.client_verified==true)..'}')
end
