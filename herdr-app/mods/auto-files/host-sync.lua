-- Syncs visible normal file splits for a Herdr auto-files host to a JSON file.
local state_file = vim.g.herdr_host_state
if not state_file or state_file == "" then
  return
end

local dir = vim.fn.fnamemodify(state_file, ":h")
if dir and dir ~= "" then
  pcall(vim.fn.mkdir, dir, "p")
end

local last_json = nil
local scheduled = false

local function collect_state()
  local files = {}
  local seen = {}
  local split_count = 0
  for _, win in ipairs(vim.api.nvim_tabpage_list_wins(0)) do
    local ok_cfg, cfg = pcall(vim.api.nvim_win_get_config, win)
    if ok_cfg and cfg.relative == "" then
      local buf = vim.api.nvim_win_get_buf(win)
      local bt = vim.bo[buf].buftype
      local name = vim.api.nvim_buf_get_name(buf)
      if bt == "" and name and name ~= "" then
        split_count = split_count + 1
        local key = name:gsub("\\", "/"):lower()
        if not seen[key] then
          seen[key] = true
          table.insert(files, name)
        end
      end
    end
  end
  return { splitCount = split_count, files = files }
end

local function write_state(force)
  scheduled = false
  local ok, encoded = pcall(vim.json.encode, collect_state())
  if not ok or not encoded then
    return
  end
  if not force and encoded == last_json then
    return
  end
  last_json = encoded
  local tmp = state_file .. ".tmp"
  local f = io.open(tmp, "wb")
  if f then
    f:write(encoded)
    f:close()
    os.remove(state_file)
    os.rename(tmp, state_file)
  end
end

local function schedule_write()
  if scheduled then
    return
  end
  scheduled = true
  vim.defer_fn(function()
    pcall(write_state, false)
  end, 40)
end

local grp = vim.api.nvim_create_augroup("HerdrAutoFilesSync", { clear = true })
vim.api.nvim_create_autocmd({ "BufWinEnter", "WinClosed", "BufEnter", "BufFilePost", "BufDelete", "TabEnter" }, {
  group = grp,
  callback = schedule_write,
})

vim.api.nvim_create_autocmd("VimLeavePre", {
  group = grp,
  callback = function()
    pcall(os.remove, state_file)
  end,
})

pcall(write_state, true)
