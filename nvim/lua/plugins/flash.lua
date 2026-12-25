-- Rebind <leader>ff to flash's on-screen search/jump; disable all other default flash keybinds
return {
  {
    "folke/flash.nvim",
    keys = {
      { "s", mode = { "n", "x", "o" }, false },
      { "S", mode = { "n", "o", "x" }, false },
      { "r", mode = "o", false },
      { "R", mode = { "o", "x" }, false },
      { "<c-s>", mode = { "c" }, false },
      { "<c-space>", mode = { "n", "o", "x" }, false },
      {
        "<leader>ff",
        function()
          require("flash").jump()
        end,
        desc = "Flash Search (on-screen jump)",
      },
    },
  },
}
