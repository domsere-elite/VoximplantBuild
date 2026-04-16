/**
 * Outbound Agent Call Scenario
 *
 * Handles outbound calls where a human agent is on the line.
 * Flow: Dial contact → AMD check → Connect to agent → Record → Track events
 *
 * Custom data expected:
 *   callId, phone, agentId, campaignId, contactId, amdEnabled
 */

require(Modules.ApplicationStorage);

var callData;
var outboundCall;
var agentCall;

VoxEngine.addEventListener(AppEvents.Started, function(e) {
  // Parse custom data passed from the backend
  try {
    callData = JSON.parse(VoxEngine.customData());
  } catch (err) {
    Logger.write('Failed to parse custom data: ' + err.message);
    VoxEngine.terminate();
    return;
  }

  Logger.write('Starting outbound agent call to: ' + callData.phone);
  Logger.write('Call ID: ' + callData.callId);

  // Place the outbound call
  outboundCall = VoxEngine.callPSTN(callData.phone, DEFAULT_CALLER_ID);

  outboundCall.addEventListener(CallEvents.Connected, onCallConnected);
  outboundCall.addEventListener(CallEvents.Disconnected, onCallDisconnected);
  outboundCall.addEventListener(CallEvents.Failed, onCallFailed);

  // Start recording immediately
  outboundCall.record({ stereo: RECORDING_STEREO, format: RECORDING_FORMAT });
});

function onCallConnected(e) {
  Logger.write('Outbound call connected');

  notifyCallEvent(callData.callId, 'call.answered', {
    fromNumber: DEFAULT_CALLER_ID,
  });

  // If AMD is enabled, detect before connecting to agent
  if (callData.amdEnabled && AMD_CONFIG.enabled) {
    Logger.write('Starting AMD detection');

    outboundCall.detectAnsweringMachine({
      initialSilence: AMD_CONFIG.initialSilenceMs,
      greeting: AMD_CONFIG.greetingMs,
      afterGreetingDelay: AMD_CONFIG.afterGreetingMs,
    });

    outboundCall.addEventListener(CallEvents.MachineDetected, function() {
      Logger.write('Machine detected — hanging up');
      notifyCallEvent(callData.callId, 'call.amd_result', { result: 'machine' });
      outboundCall.hangup();
    });

    outboundCall.addEventListener(CallEvents.HumanDetected, function() {
      Logger.write('Human detected — connecting to agent');
      notifyCallEvent(callData.callId, 'call.amd_result', { result: 'human' });
      connectToAgent();
    });
  } else {
    // No AMD — connect to agent immediately
    connectToAgent();
  }
}

function connectToAgent() {
  Logger.write('Connecting to agent: ' + callData.agentId);

  // Call the agent via Voximplant user (WebRTC/SIP)
  // The agent connects via the Voximplant Web SDK in the frontend
  agentCall = VoxEngine.callUser(callData.agentId, {
    displayName: callData.phone,
    extraHeaders: {
      'X-Call-Id': callData.callId,
      'X-Campaign-Id': callData.campaignId || '',
      'X-Contact-Id': callData.contactId || '',
    },
  });

  agentCall.addEventListener(CallEvents.Connected, function() {
    Logger.write('Agent connected — bridging calls');
    VoxEngine.sendMediaBetween(outboundCall, agentCall);
  });

  agentCall.addEventListener(CallEvents.Disconnected, function() {
    Logger.write('Agent disconnected');
    outboundCall.hangup();
  });

  agentCall.addEventListener(CallEvents.Failed, function(e) {
    Logger.write('Agent call failed: ' + e.reason);
    // Agent didn't answer — could route to voicemail or hang up
    notifyCallEvent(callData.callId, 'call.ended', {
      reason: 'agent_unavailable',
    });
    outboundCall.hangup();
  });
}

function onCallDisconnected(e) {
  Logger.write('Call disconnected');

  // Send recording URL if available
  if (e.record && e.record.url) {
    notifyCallEvent(callData.callId, 'call.recording_ready', {
      url: e.record.url,
      duration: e.record.duration,
      format: RECORDING_FORMAT,
    });
  }

  notifyCallEvent(callData.callId, 'call.ended', {
    reason: 'normal_disconnect',
    duration: e.duration,
  });

  // Clean up agent call if still active
  if (agentCall) {
    try { agentCall.hangup(); } catch (err) { /* already disconnected */ }
  }

  VoxEngine.terminate();
}

function onCallFailed(e) {
  Logger.write('Call failed: ' + e.reason + ' code=' + e.code);

  notifyCallEvent(callData.callId, 'call.ended', {
    reason: e.reason || 'call_failed',
    code: e.code,
  });

  VoxEngine.terminate();
}
