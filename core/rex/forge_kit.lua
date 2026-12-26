-- forge-kit managed Rex integration
-- Runs in the loaded Rex configuration. No shell or focus-dependent terminal writes.
local forge = "forge"
local terminal = "com.superlogical.terminal"
local active = setmetatable({}, { __mode = "v" })
local statuses = {
  cancelled = true, timeout = true, no_client = true, unsupported = true,
  busy = true, failed = true,
}

local function result(status, detail)
  return { status = status, detail = detail }
end

local function no_answer(why, detail)
  return result(statuses[why] and why or "failed", detail)
end

-- Rex can suspend prompts only on a direct, unprotected action stack.
-- Build each prompt and process its result in protected non-UI phases.
local function prompt(kind, options, continuation)
  if type(options.title) ~= "string" or options.title == "" then
    return result("failed", "Invalid prompt title.")
  end
  if kind == "pick" then
    local seen = {}
    for _, item in ipairs(options.items) do
      if type(item.id) ~= "string" or item.id == "" or seen[item.id] or
         type(item.title) ~= "string" or (item.subtitle ~= nil and type(item.subtitle) ~= "string") then
        return result("failed", "Invalid prompt items.")
      end
      seen[item.id] = true
    end
  end
  local encoded = rex.json.encode(options)
  if type(encoded) ~= "string" or #encoded > 512 * 1024 then
    return result("failed", "Invalid or oversized prompt.")
  end
  return { kind = kind, options = options, continuation = continuation }
end

local function run_modal(fn)
  -- The live action holds this token while it waits. If Rex aborts an action
  -- with an unexpected UI exception, the token can be collected.
  if active[1] then collectgarbage("collect") end
  if active[1] then return result("busy") end
  local token = {}
  active[1] = token
  local ok, value = pcall(fn)
  while ok and type(value) == "table" and value.continuation do
    local answer, why, detail
    if value.kind == "pick" then
      answer, why, detail = rex.ui.pick(value.options)
    else
      answer, why, detail = rex.ui.input(value.options)
    end
    ok, value = pcall(value.continuation, answer, why, detail)
  end
  if active[1] == token then active[1] = nil end
  if not ok or type(value) ~= "table" then
    return result("failed", "Rex action failed. Check the terminal and retry manually.")
  end
  return value
end

local function command(cwd, argv, timeout)
  local r = rex.exec(argv, { cwd = cwd, timeout = timeout or 15 })
  if not r or not r.ok then return nil end
  local decoded = rex.json.decode(r.stdout)
  if type(decoded) ~= "table" then return nil end
  return decoded
end

local function root_for(cwd, timeout)
  local data = command(cwd, { forge, "rex", "navigation", "--json", "--root-only" }, timeout)
  local root = data and data.workbench_root
  if type(root) == "string" and root:sub(1, 1) == "/" and not root:find("%z") then return root end
end

local function terminal_call(block, method)
  return rex.block.call(terminal, method, { block_id = block })
end

-- Resolve local POSIX paths without normalizing away invalid URI input.
local function directory(cwd, allow_uri, timeout)
  if type(cwd) ~= "string" or cwd:find("%z") then return nil end
  if allow_uri and cwd:sub(1, 7) == "file://" then
    if cwd:find("[?#]") then return nil end
    local host, path = cwd:match("^file://([^/]*)(/.*)$")
    if not host then return nil end
    host = host:lower()
    if host ~= "" and host ~= "localhost" then
      local r = rex.exec({ "/bin/hostname" }, { timeout = timeout or 15 })
      if not r or not r.ok or type(r.stdout) ~= "string" or
         r.stdout:gsub("\n$", ""):lower() ~= host then return nil end
    end
    local position = 1
    while true do
      local percent = path:find("%", position, true)
      if not percent then break end
      if not path:sub(percent + 1, percent + 2):match("^%x%x$") then return nil end
      position = percent + 3
    end
    cwd = path:gsub("%%(%x%x)", function(hex) return string.char(tonumber(hex, 16)) end)
  end
  if cwd:sub(1, 1) ~= "/" or cwd:find("%z") then return nil end
  local r = rex.exec({ "/bin/pwd", "-P" }, { cwd = cwd, timeout = timeout or 15 })
  if not r or not r.ok or type(r.stdout) ~= "string" then return nil end
  local real = r.stdout:gsub("\n$", "")
  if real:sub(1, 1) ~= "/" or real:find("%z") then return nil end
  return real
end

local function terminal_directory(block, timeout)
  local pwd = terminal_call(block, "pwd")
  local process = terminal_call(block, "process")
  if type(pwd) ~= "table" or type(process) ~= "table" then return nil end
  local cwd
  for _, key in ipairs({ "cwd", "pwd", "path" }) do
    if pwd[key] ~= nil then
      local real = directory(pwd[key], true, timeout)
      if not real or (cwd and cwd ~= real) then return nil end
      cwd = real
    end
  end
  local foreground = process.foreground
  if type(foreground) == "table" and foreground.cwd ~= nil then
    local real = directory(foreground.cwd, false, timeout)
    if not real or (cwd and cwd ~= real) then return nil end
    cwd = real
  end
  return cwd
end

local function fixed_context(ctx, cwd, root)
  return { block = ctx.block_id, cwd = cwd, root = root, rex_session_id = ctx.session_id,
           origin = ctx.origin, server = ctx.server, client_id = ctx.client_id }
end

local function context(ctx, args, timeout)
  if type(ctx.block_id) ~= "string" or ctx.block_id == "" or
     type(ctx.session_id) ~= "string" or ctx.session_id == "" or ctx.server then
    return nil
  end
  local cwd = terminal_directory(ctx.block_id, timeout)
  if not cwd then return nil end
  local root = root_for(cwd, timeout)
  if type(root) ~= "string" then return nil end
  -- An API caller may supply its own cwd for cross-checking only.
  if ctx.origin == "api" and type(args.cwd) ~= "string" then return nil end
  if args.cwd ~= nil then
    local supplied = directory(args.cwd, false, timeout)
    if not supplied or (supplied ~= cwd and root_for(supplied, timeout) ~= root) then return nil end
  end
  return fixed_context(ctx, cwd, root)
end

-- CLI questions are read-only UI actions and can resolve their own workbench.
local function ask_context(ctx, args, timeout)
  if ctx.origin ~= "cli" or ctx.server or args.cwd == nil then return context(ctx, args, timeout) end
  local cwd = directory(args.cwd, false, timeout)
  if not cwd then return nil end
  local root = root_for(cwd, timeout)
  if type(root) ~= "string" then return nil end
  return fixed_context(ctx, cwd, root)
end

local function same_context(ctx, args, fixed, resolver)
  local current = (resolver or context)(ctx, args)
  return current and current.block == fixed.block and current.cwd == fixed.cwd and
    current.root == fixed.root and current.rex_session_id == fixed.rex_session_id and
    current.origin == fixed.origin and current.server == fixed.server and current.client_id == fixed.client_id
end

local function questions_available()
  return rex.ui and type(rex.ui.pick) == "function" and type(rex.ui.input) == "function"
end

-- A successful question with one identifiable connected app proves that
-- client's capability. A mixed roster cannot identify the responder.
local unsupported_roster, supported_client
local observed_roster, observation_epoch = nil, 0
local function connected_roster()
  local listed, clients = pcall(rex.call, "client.list", { kinds = { "app" } })
  local connected, seen, count, identifiable = {}, {}, 0, true
  if listed and type(clients) == "table" and type(clients.clients) == "table" then
    for _, client in ipairs(clients.clients) do
      -- client.list retains disconnected apps temporarily with state "lost".
      if type(client) == "table" and (client.connection_state == nil or client.connection_state == "connected") then
        count = count + 1
        local id, version = client.client_id, client.version
        if version == nil and type(client.info) == "table" then version = client.info.version end
        if client.connection_state ~= "connected" or type(id) ~= "string" or id == "" or
           type(version) ~= "string" or version == "" then
          identifiable = false
        elseif seen[id] then
          identifiable = false
        else
          seen[id] = true
          connected[#connected + 1] = string.format("%q:%q", id, version)
        end
      end
    end
  end
  table.sort(connected)
  local roster = identifiable and count > 0 and table.concat(connected, ",") or nil
  if observed_roster ~= roster or roster == nil then
    observation_epoch = observation_epoch + 1
    observed_roster = roster
  end
  if unsupported_roster ~= roster then unsupported_roster = nil end
  local present = false
  for _, key in ipairs(connected) do
    if key == supported_client then present = true end
  end
  if not roster or not present then supported_client = nil end
  return roster, count, observation_epoch
end

local function ask(ctx, args, pick)
  if args.probe == true then
    if not questions_available() then return result("unsupported") end
    local ok, fixed = pcall(ask_context, ctx, args, 0.3)
    if not ok or not fixed then return result("failed", "Cannot resolve the originating workbench.") end
    local roster, count = connected_roster()
    if count == 0 then return result("no_client") end
    if roster and unsupported_roster == roster then
      return { status = "unsupported", client_unsupported = true }
    end
    if supported_client then return { status = "available", client_verified = true } end
    return result("unverified")
  end
  if not questions_available() then return result("unsupported") end
  local roster, count, epoch = connected_roster()
  local outcome = run_modal(function()
    local fixed = ask_context(ctx, args)
    if not fixed then return result("failed", "Cannot resolve the originating workbench.") end
    local q = args.question
    if type(q) ~= "table" or type(q.question) ~= "string" or q.question == "" or
       type(args.timeout) ~= "number" or args.timeout <= 0 or args.timeout > 3600 then
      return result("failed", "Invalid question.")
    end
    local title = q.question
    if type(q.header) == "string" and q.header ~= "" then title = q.header .. ": " .. title end
    if not pick then
      if (q.placeholder ~= nil and type(q.placeholder) ~= "string") or
         (q.value ~= nil and type(q.value) ~= "string") then return result("failed", "Invalid question.") end
      return prompt("input", {
        title = title, placeholder = q.placeholder, value = q.value, timeout = args.timeout,
      }, function(answer, why, detail)
        if answer == nil then return no_answer(why, detail) end
        if type(answer) ~= "string" then return result("failed", "Unexpected input result.") end
        if not same_context(ctx, args, fixed, ask_context) then return result("failed", "Origin changed.") end
        return { status = "answered", answer = { kind = "text", text = answer } }
      end)
    end
    if q.multiple and q.allow_other then return result("failed", "Incompatible selection modes.") end
    if type(q.options) ~= "table" or #q.options == 0 or #q.options > 2000 then
      return result("failed", "Invalid options.")
    end
    if (q.multiple ~= nil and type(q.multiple) ~= "boolean") or
       (q.allow_other ~= nil and type(q.allow_other) ~= "boolean") then
      return result("failed", "Invalid selection modes.")
    end
    local items, labels = {}, {}
    for _, option in ipairs(q.options) do
      if type(option.id) ~= "string" or option.id == "" or type(option.label) ~= "string" or labels[option.id] or
         (option.description ~= nil and type(option.description) ~= "string") then
        return result("failed", "Invalid options.")
      end
      labels[option.id] = option.label
      items[#items + 1] = { id = option.id, title = option.label, subtitle = option.description }
    end
    return prompt("pick", {
      title = title, items = items, multiple = q.multiple, allow_other = q.allow_other,
      timeout = args.timeout,
    }, function(answer, why, detail)
      if answer == nil then return no_answer(why, detail) end
      if not same_context(ctx, args, fixed, ask_context) then return result("failed", "Origin changed.") end
      if q.multiple and type(answer) == "table" then
        local ids, chosen, seen = {}, {}, {}
        for _, id in ipairs(answer) do
          if not labels[id] or seen[id] then return result("failed", "Unexpected selection.") end
          seen[id] = true
          ids[#ids + 1], chosen[#chosen + 1] = id, labels[id]
        end
        for key in pairs(answer) do
          if type(key) ~= "number" or key < 1 or key > #ids or key % 1 ~= 0 then
            return result("failed", "Unexpected selection.")
          end
        end
        return { status = "answered", answer = { kind = "options", option_ids = ids, labels = chosen } }
      end
      if q.allow_other and type(answer) == "table" and type(answer.text) == "string" then
        return { status = "answered", answer = { kind = "other", text = answer.text } }
      end
      if not q.multiple and type(answer) == "string" and labels[answer] then
        return { status = "answered", answer = { kind = "option", option_id = answer, label = labels[answer] } }
      end
      return result("failed", "Unexpected selection.")
    end)
  end)
  if outcome.status == "no_client" then
    supported_client = nil
  elseif outcome.status == "unsupported" or outcome.status == "answered" then
    local after, _, after_epoch = connected_roster()
    if outcome.status == "unsupported" then
      supported_client = nil
      if roster and after == roster and after_epoch == epoch then unsupported_roster = roster end
    else
      unsupported_roster = nil
      if roster and count == 1 and after == roster and after_epoch == epoch then supported_client = roster end
    end
  end
  return outcome
end

local function pick_items(title, items, continuation)
  if #items > 2000 then return result("failed", "Too many choices.") end
  return prompt("pick", { title = title, items = items, timeout = 300 }, function(selected, why, detail)
    if selected == nil then return no_answer(why, detail) end
    if type(selected) ~= "string" then return result("failed", "Unexpected selection.") end
    return continuation(selected)
  end)
end

local function encode(value)
  return rex.json.encode(value)
end

local function observations(fixed)
  local process = terminal_call(fixed.block, "process")
  local pwd = terminal_call(fixed.block, "pwd")
  local input_mode = terminal_call(fixed.block, "input_mode")
  local list = rex.session.list_blocks{ session_id = fixed.rex_session_id }
  if type(process) ~= "table" or type(pwd) ~= "table" or type(input_mode) ~= "table" or
     type(list) ~= "table" or type(list.blocks) ~= "table" then return nil end
  local count = 0
  for _, block in ipairs(list.blocks) do
    if block.block_id == fixed.block and block.window_id then count = count + 1 end
  end
  if count ~= 1 then return nil end
  return { process = process, pwd = pwd, input_mode = input_mode, rex_session_id = fixed.rex_session_id,
           origin = fixed.origin, server = fixed.server }
end

local function identity(fixed, obs)
  if not obs then return nil end
  local data = command(fixed.cwd, { forge, "rex", "identity", "--block", fixed.block,
    "--observations", encode(obs) })
  if not data or data.block_id ~= fixed.block or data.workbench_root ~= fixed.root or
     type(data.session_id) ~= "string" or type(data.name) ~= "string" or
     type(data.process) ~= "table" or type(data.process.pid) ~= "number" or
     type(data.process.tty) ~= "string" or type(data.process.started) ~= "string" then return nil end
  return data
end

local function same_identity(first, second)
  return second and first.session_id == second.session_id and first.name == second.name and
    first.block_id == second.block_id and first.workbench_root == second.workbench_root and
    first.window_id == second.window_id and first.rex_session_id == second.rex_session_id and
    first.observations_sha256 == second.observations_sha256 and
    first.process.pid == second.process.pid and first.process.started == second.process.started and
    first.process.tty == second.process.tty
end

local function pending(fixed, target, item, action)
  local argv = { forge, "rex", "pending", "--json", "--session", target.session_id }
  if item then
    argv[#argv + 1] = "--kind"; argv[#argv + 1] = item.kind
    argv[#argv + 1] = "--id"; argv[#argv + 1] = item.id
    argv[#argv + 1] = "--action"; argv[#argv + 1] = action
  end
  local data = command(fixed.cwd, argv)
  if not data or data.workbench_root ~= fixed.root or type(data.pending) ~= "table" or
     type(data.revocable) ~= "table" then return nil end
  return data
end

local prefixes = {
  spec = { approve = "确认规格 " },
  runbook = { approve = "批准 ", revoke = "撤销 " },
  fast_track = { approve = "快轨批准 ", revoke = "快轨撤销 " },
  review_waiver = { approve = "批准 " },
  baseline_waiver = { approve = "批准 " },
  break_glass = { approve = "进入应急模式 ", revoke = "撤销应急模式 " },
}

local function line_for(item, action)
  local prefix = prefixes[item.kind] and prefixes[item.kind][action]
  if not prefix or type(item.id) ~= "string" or not item.id:match("^[%w_][%w_.%-]*$") then return nil end
  return prefix .. item.id
end

local function has_action(item, action)
  for _, allowed in ipairs(item.actions or {}) do
    if allowed == action then return true end
  end
  return false
end

local function approval(ctx, args)
  local fixed = context(ctx, args)
  local target = fixed and identity(fixed, observations(fixed))
  if not target then return result("failed", "Cannot verify the current Codex main session. Use manual confirmation.") end
  local available = pending(fixed, target)
  if not available then return result("failed", "Cannot read pending approvals.") end
  local rows, options = {}, {}
  for _, group in ipairs({ { available.pending, "approve" }, { available.revocable, "revoke" } }) do
    for _, item in ipairs(group[1]) do
      local action = group[2]
      local line = line_for(item, action)
      if line and has_action(item, action) and type(item.fingerprint) == "string" then
        rows[#rows + 1] = { item = item, action = action, line = line }
        options[#options + 1] = { id = tostring(#rows), title = line, subtitle = item.kind .. " · " .. item.status }
      end
    end
  end
  local incomplete = type(available.unverified) == "table" and #available.unverified > 0
  local warning = "Some approvals could not be verified. Check the ledger and retry."
  if #rows == 0 then
    if incomplete then return result("failed", warning) end
    return result("no_candidates", "No pending or revocable approvals.")
  end
  local title = "Forge: Approve or revoke"
  if incomplete then title = title .. "\n" .. warning end
  return pick_items(title, options, function(chosen)
    local selection = rows[tonumber(chosen) or 0]
    if not selection then return result("failed", "Unknown approval.") end
    local item, action, line = selection.item, selection.action, selection.line
    local detail = table.concat({
      "Session: " .. target.name, "Workbench: " .. fixed.root,
      "Task: " .. encode(item.task_ids), "Status: " .. item.status,
      "Target: " .. encode(item.target), "Summary: " .. encode(item.summary),
      "Scope: " .. encode(item.scope), "Versions: " .. encode(item.versions),
      "Risk: " .. encode(item.risk), "Impact: " .. encode(item.impact),
      "Timing: " .. encode(item.timing),
      "Verify this is the intended Codex main session and its input is empty. Do not type until submission.",
    }, "\n")
    return pick_items(detail, {
      { id = "confirm", title = "Confirm " .. line, subtitle = "Submit to " .. target.name },
      { id = "cancel", title = "Cancel" },
    }, function(confirmed)
      if confirmed ~= "confirm" then return result("cancelled") end
      if not same_context(ctx, args, fixed) then return result("failed", "Origin changed. Use manual confirmation.") end
      local obs = observations(fixed)
      local fresh = identity(fixed, obs)
      if not same_identity(target, fresh) then
        return result("failed", "Codex session changed. Use manual confirmation.")
      end
      local reread = pending(fixed, fresh, item, action)
      if reread and type(reread.unverified) == "table" and #reread.unverified > 0 then
        return result("failed", warning)
      end
      local valid = false
      if reread then
        for _, other in ipairs(action == "approve" and reread.pending or reread.revocable) do
          if other.id == item.id and other.kind == item.kind and other.fingerprint == item.fingerprint and
             has_action(other, action) then valid = true end
        end
      end
      if not valid then return result("failed", "Approval changed or expired. Confirm again.") end
      local prepared = command(fixed.cwd, { forge, "rex", "prepare-submit",
        "--identity", encode(target), "--observations", encode(obs),
        "--kind", item.kind, "--id", item.id, "--action", action, "--fingerprint", item.fingerprint })
      if not prepared then return result("failed", "Cannot prepare approval. Check the terminal before retrying.") end
      if prepared.status ~= "prepared" then return result(prepared.status or "failed") end
      -- Do not attempt a terminal write until the exact validated line and same target are confirmed.
      local final = same_context(ctx, args, fixed) and identity(fixed, observations(fixed))
      if prepared.line ~= line or not same_identity(target, final) or
         (type(prepared.expires_at) == "number" and prepared.expires_at <= os.time()) then
        if type(prepared.token) == "string" then
          command(fixed.cwd, { forge, "rex", "cancel-submit", "--identity", encode(target),
            "--token", prepared.token })
        end
        return result("failed", "Target or directive changed before submission.")
      end
      if type(prepared.token) ~= "string" or type(prepared.expires_at) ~= "number" then
        return result("failed", "Missing submission binding or expiry.")
      end
      local ok, response, err = pcall(rex.block.call, terminal, "write", { block_id = fixed.block, data = line .. "\r" })
      if not ok or response == nil or response == false or err or
         (type(response) == "table" and response.ok == false) then
        return result("failed", "Submission outcome is unknown. Check the terminal and ledger before any manual retry.")
      end
      return result("submitted", "Submitted to Codex. Await the human prompt hook's ledger witness.")
    end)
  end)
end

local function navigation(fixed)
  local data = command(fixed.cwd, { forge, "rex", "navigation", "--json" })
  if data and data.workbench_root == fixed.root then return data end
end

local function select_task(title, tasks, continuation)
  if type(tasks) ~= "table" or #tasks == 0 then
    return result("no_candidates", "No eligible tasks.")
  end
  local options = {}
  for _, task in ipairs(tasks) do
    local subtitle = task.status .. " · " .. task.endpoint
    if type(task.brief) == "table" then
      subtitle = subtitle .. " · Children: " .. tostring(task.brief.child_count) ..
        " · Pending absorption: " .. tostring(task.brief.pending_absorb)
      for _, repo in ipairs(task.brief.repos or {}) do
        local reviews = {}
        for _, review in ipairs(repo.reviews or {}) do
          reviews[#reviews + 1] = tostring(review.role or "?") .. "=" .. tostring(review.status or "missing") ..
            "/" .. tostring(review.freshness or "unknown")
        end
        subtitle = subtitle .. " · " .. repo.repo .. ":" .. repo.branch .. " " .. repo.delivery_label ..
          " Review " .. (#reviews > 0 and table.concat(reviews, ", ") or "missing")
      end
    end
    if type(task.gaps) == "table" and #task.gaps > 0 then
      subtitle = subtitle .. " · " .. table.concat(task.gaps, "; ")
    end
    options[#options + 1] = { id = task.task_id, title = task.task_id .. " · " .. task.title, subtitle = subtitle }
  end
  return pick_items(title, options, function(chosen)
    for _, task in ipairs(tasks) do
      if chosen == task.task_id then return continuation(task) end
    end
    return result("failed", "Unknown task.")
  end)
end

local function open_target(fixed, target)
  if type(target) ~= "string" or target == "" then return result("unavailable", "Resource unavailable.") end
  if type(fixed.client_id) ~= "string" or fixed.client_id == "" then return result("no_client") end
  local opened = rex.exec({ "rex", "open", "--client", fixed.client_id, target }, { cwd = fixed.cwd, timeout = 10 })
  return opened and opened.ok and result("opened") or result("failed", "Could not open the resource.")
end

local function task_navigation(ctx, args, mode)
  local fixed = context(ctx, args)
  local data = fixed and navigation(fixed)
  if not data then return result("failed", "Cannot resolve the current workbench.") end
  if mode == "observatory" then
    if not args.task_id then return open_target(fixed, data.observatory) end
    for _, task in ipairs(data.tasks or {}) do
      if task.task_id == args.task_id then
        for _, resource in ipairs(task.resources or {}) do
          if resource.label == "Observatory" then return open_target(fixed, resource.target) end
        end
      end
    end
    return result("unavailable", "Task Observatory unavailable.")
  end
  return select_task(mode == "parents" and "Forge: Select Parent Task" or "Forge: Task Status & Gaps",
    mode == "parents" and data.parents or data.tasks, function(task)
    if not same_context(ctx, args, fixed) then return result("failed", "Origin changed.") end
    local fresh = navigation(fixed)
    local current
    for _, candidate in ipairs(fresh and (mode == "parents" and fresh.parents or fresh.tasks) or {}) do
      if candidate.task_id == task.task_id then current = candidate end
    end
    if not current then return result("unavailable", "Task is no longer eligible.") end
    if mode == "parents" then return { status = "answered", task_id = current.task_id, task = current } end
    local options = {}
    for i, resource in ipairs(current.resources or {}) do
      options[#options + 1] = { id = tostring(i), title = resource.label }
    end
    if #options == 0 then return result("unavailable", table.concat(current.gaps or {}, "; ")) end
    return pick_items(current.task_id .. "\n" .. table.concat(current.gaps or {}, "\n"), options, function(selected)
      local resource = current.resources[tonumber(selected) or 0]
      if not resource or not same_context(ctx, args, fixed) then return result("failed", "Origin or resource changed.") end
      local latest = navigation(fixed)
      for _, candidate in ipairs(latest and latest.tasks or {}) do
        if candidate.task_id == current.task_id then
          for _, verified in ipairs(candidate.resources or {}) do
            if verified.target == resource.target and verified.label == resource.label then
              return open_target(fixed, verified.target)
            end
          end
        end
      end
      return result("unavailable", "Resource changed or is no longer available.")
    end)
  end)
end

rex.action{ name = "forge_ask_pick", title = "Forge: Ask with Options",
  run = function(ctx, args) return ask(ctx, args or {}, true) end }
rex.action{ name = "forge_ask_input", title = "Forge: Ask for Input",
  run = function(ctx, args) return ask(ctx, args or {}, false) end }
rex.action{ name = "forge_approve", title = "Forge: Approve Pending…",
  run = function(ctx, args) return run_modal(function() return approval(ctx, args or {}) end) end }
rex.action{ name = "forge_task_status", title = "Forge: Task Status & Gaps",
  run = function(ctx, args) return run_modal(function() return task_navigation(ctx, args or {}, "tasks") end) end }
rex.action{ name = "forge_open_observatory", title = "Forge: Open Observatory",
  run = function(ctx, args) return run_modal(function() return task_navigation(ctx, args or {}, "observatory") end) end }
rex.action{ name = "forge_select_parent", title = "Forge: Select Parent Task",
  run = function(ctx, args) return run_modal(function() return task_navigation(ctx, args or {}, "parents") end) end }
