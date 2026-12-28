# Fork Homebrew cask for MashellHan/MausBot (distinct from upstream milind-soni/OpenMausBot).
# Update `version` and pin verified SHA-256 digests for both DMGs after publishing a stable
# MashellHan/MausBot macOS release (see docs/releasing.md).
cask "mausbot" do
  arch arm: "arm64", intel: "x64"

  version "0.1.169"
  sha256 arm:   :no_check,
         intel: :no_check

  url "https://github.com/MashellHan/MausBot/releases/download/v#{version}/MausBot-#{version}-#{arch}.dmg"
  name "MausBot"
  desc "Desktop workspace for AI assistants (MashellHan/MausBot fork)"
  homepage "https://github.com/MashellHan/MausBot"

  auto_updates true
  depends_on macos: :monterey

  app "MausBot.app"
end
