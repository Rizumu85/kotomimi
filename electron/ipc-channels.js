// Single source of truth for renderer → main IPC channels reachable through the
// generic `window.electron.invoke(channel, data)` bridge.
//
// preload.js derives its invoke allowlist from INVOKE_CHANNELS instead of a
// hand-maintained copy, and ipc-channels.test.js guards both directions against
// drift: every allowlist entry must resolve to a real `ipcMain.handle(...)`
// (catching dead placeholders like the old 'invoke-channel'), and every handler
// must be reachable (allowlisted, externally registered, or a dedicated bridge).
//
// Adding an IPC channel the renderer invokes = add its name here. That's it —
// the allowlist and the guard follow automatically.

// Channels whose handlers are registered by a third-party library, not by our
// own `ipcMain.handle` — allowlisted so the renderer can call them, but they
// have no handler in electron/*.js for the guard to find.
export const EXTERNAL_INVOKE_CHANNELS = [
  // electron-audio-loopback registers these in its initMain().
  'enable-loopback-audio',
  'disable-loopback-audio',
];

// Channels that HAVE an `ipcMain.handle` but are intentionally NOT on the
// generic renderer invoke allowlist — the reverse guard exempts them so an
// unallowlisted handler here isn't flagged as accidentally dropped. The Better
// Auth cookieAPI bridge exposes get/getAll/set (which use the allowlisted
// get-cookies/set-cookie); 'clear-cookies' has a handler but no renderer path
// today (no cookieAPI.clear, no invoke('clear-cookies')) — dead until wired,
// and kept off the generic allowlist meanwhile.
export const BRIDGE_ONLY_CHANNELS = [
  'clear-cookies',
];

export const INVOKE_CHANNELS = [
  // Audio system / virtual devices
  'check-audio-system',
  'open-directory',
  'open-external',
  'create-virtual-speaker',
  'repair-virtual-audio',
  'get-cookies',
  'set-cookie',
  'check-vbcable',
  'install-vbcable',
  'check-sokuji-audio',
  // System audio capture
  'supports-system-audio-capture',
  'list-system-audio-sources',
  'connect-system-audio-source',
  'disconnect-system-audio-source',
  // Per-application capture (Windows): start/stop the capture helper
  'start-app-audio-capture',
  'stop-app-audio-capture',
  // Deep-link into the macOS privacy pane a denied capture needs
  'open-privacy-settings',
  'get-tcc-display-name',
  // Windows: who holds a microphone that would not open, and the settings that fix it
  'list-microphone-users',
  'open-windows-settings',
  // Screen recording permission (macOS)
  'check-screen-recording-permission',
  // Linux: fix PipeWire monitor source volume after loopback capture starts
  'fix-monitor-volume',
  // WebSocket header injection (renderer → main)
  'ws-headers-set',
  'ws-headers-clear',
  // Fork: sharing this computer's models on the local network (electron/lan-server.js)
  'lan:start',
  'lan:stop',
  'lan:reply',
  'lan:reply-voice',
  'lan:send',
  'lan:close-socket',
  // Fork: whether the system's firewall lets other devices reach it (electron/lan-firewall.js)
  'lan:firewall-status',
  'lan:firewall-allow',
  // Fork: the devices of the local network whose models this app can use (electron/lan-discover.js)
  'lan:discover',
  // Fork: the native recognition engine the app downloads and runs (electron/native-engine.js)
  'native-engine:get',
  'native-engine:download',
  'native-engine:cancel',
  'native-engine:remove',
  'native-engine:start',
  'native-engine:stop',
  'native-engine:stream-open',
  'native-engine:stream-audio',
  'native-engine:stream-end',
  'native-engine:stream-abort',
  // Fork: a recognition engine on another device — its live recognitions (electron/remote-engine.js)
  'remote-engine:stream-open',
  'remote-engine:stream-audio',
  'remote-engine:stream-end',
  'remote-engine:stream-abort',
  // Fork: the native translation engine — llama.cpp's server, run the same way (electron/native-engine.js)
  'native-translator:get',
  'native-translator:download',
  'native-translator:cancel',
  'native-translator:remove',
  'native-translator:start',
  'native-translator:stop',
  // Fork: the native feedback engine — the same server with a chat model, run the same way
  'native-coach:get',
  'native-coach:download',
  'native-coach:cancel',
  'native-coach:remove',
  'native-coach:start',
  'native-coach:stop',
  // Fork: the native voice engine — audio.cpp with a model that speaks, and the sentences asked of it
  'native-voice:get',
  'native-voice:download',
  'native-voice:cancel',
  'native-voice:remove',
  'native-voice:start',
  'native-voice:stop',
  'native-voice:speak',
  'native-voice:speak-stop',
  'native-voice:warm',
  // Fork: the user's own voices, recordings a cloning voice model speaks from (electron/voice-library.js)
  'voice-library:list',
  'voice-library:add',
  'voice-library:remove',
  'voice-library:rename',
  'voice-library:recording',
  'voice-library:warm-reads',
  'voice-library:remove-take',
  'voice-library:export',
  // Fork: this computer's memory for native model recommendations
  'model-memory:get',
  'amd-vulkan:get',
  'amd-vulkan:set',
  'processor-only:get',
  'processor-only:set',
  'audio-engine:get',
  'audio-engine:set',
  'gpu-memory:get',
  // Fork: where the downloaded models are kept, and moving them (electron/model-storage.js)
  'model-storage:status',
  'model-storage:choose',
  'model-storage:move',
  'model-storage:cancel',
  'model-storage:reset',
  'model-storage:open',
  // Fork: starting with the computer, in the background (electron/autostart.js)
  'autostart:get',
  'autostart:set',
  // Native local-inference sidecar lifecycle
  'native-host:start',
  'native-host:stop',
  'native-host:status',
  // Self-contained sidecar bundle install/status
  'sidecar-bundle:status',
  'sidecar-bundle:install',
  'sidecar-bundle:cancel',
  'sidecar-bundle:manifest',
  'sidecar-bundle:remove',
  // Auto-update
  'update-check',
  'update-download',
  'update-install',
  'get-app-version',
  'get-audio-status',
  // Window controls (custom title bar)
  'window:minimize',
  'window:maximize-toggle',
  // Fork: a maximize or restore played by the page — where the window is to be meanwhile, and that the change itself
  // may be made (electron/window-maximize.js)
  'window:shift-place',
  'window:shift-ready',
  'window:close',
  // Appearance: the renderer's setting, so nativeTheme (menus, dialogs) agrees with the window
  'theme:set',
  // Subtitle mode
  'subtitle:enter',
  'subtitle:save-capture',
  'session-recording:start',
  'session-recording:write',
  'session-recording:end',
  'session-recording:mark',
  'session-recording:open',
  // Fork: the folder of the engines' and the app's own logs, for a bug report.
  'logs:open',
  'subtitle:exit',
  'subtitle:show-main',
  'subtitle:set-always-on-top',
  'subtitle:set-locked',
  'subtitle:set-fullscreen',
  'subtitle:fit-height',
  'subtitle:set-click-through',
  'subtitle:get-screen-bounds',
  // Popover child-window visibility (see popover-windows.js)
  'popover-window:set-visible',
  // Session-end auto-save: the renderer hands over the text, main names and
  // writes the file into Downloads.
  'transcript:save',
  // Window-close handshake: the renderer has ended its session.
  'app:close-ready',
  // Window-close handshake: whether a session is running or tearing down.
  'app:session-busy',
  // Fork: VRChat on the same computer (electron/vrchat.js)
  'vrchat:watch',
  'vrchat:chatbox',
  'vrchat:typing',
  'vrchat:note',
  // Fork: the SteamVR overlay (electron/vr-overlay.js): the main window's side, then the headset pages'
  'vr:set',
  'vr:panel',
  'vr:state',
  'vr:tune',
  'vr:command',
  'vr:ready',
  'vr:size',
  // LAN caption sharing (electron/caption-share.js)
  'caption-share:start',
  'caption-share:stop',
  'caption-share:patch',
  'caption-share:clear',
  'caption-share:state',
  'caption-share:select-address',
  'caption-share:set-wifi',
  'caption-share:present',
  // Externally-registered (electron-audio-loopback)
  ...EXTERNAL_INVOKE_CHANNELS,
];
