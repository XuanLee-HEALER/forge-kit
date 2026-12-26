-- Exercise the installed Action with real subprocess execution in an isolated environment.
local config, cwd, launcher = arg[1], arg[2], arg[3]
local actions, calls = {}, 0
local function quote(value) return "'" .. value:gsub("'", "'\\''") .. "'" end
rex = {
  action = function(def) actions[def.name] = def end,
  block = { call = function(_, method)
    if method == "pwd" then return {cwd=cwd} end
    assert(method == "process"); return {}
  end },
  exec = function(argv, opts)
    assert(opts.cwd == cwd)
    if argv[1] ~= "/bin/pwd" then
      assert(#argv == 5 and argv[1] == launcher)
      assert(table.concat(argv, " ", 2) == "rex navigation --json --root-only")
      calls = calls + 1
    end
    local words = {}
    for i, value in ipairs(argv) do words[i] = quote(value) end
    local pipe = assert(io.popen("cd " .. quote(opts.cwd) .. " && " .. table.concat(words, " ")))
    local output = pipe:read("*a")
    local ok = pipe:close()
    return {ok=ok,stdout=output}
  end,
  json = { decode = function(output)
    assert(output:find('"workbench_root"', 1, true) and output:find(cwd, 1, true))
    return {workbench_root=cwd}
  end },
  call = function(method)
    assert(method == "client.list")
    return {clients={{client_id="fixture-client",version="1.0.1",connection_state="connected"}}}
  end,
  ui = {pick=function() error("probe opened pick") end,input=function() error("probe opened input") end},
}
package.path = config .. "/?.lua;" .. package.path
assert(loadfile(config .. "/init.lua"))()
local result = actions.forge_ask_pick.run({origin="api",block_id="pane",session_id="session"}, {probe=true,cwd=cwd})
assert(result.status == "unverified", result.detail or result.status)
assert(calls == 1)
print(result.status)
