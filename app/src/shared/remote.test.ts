import { describe, expect, it } from 'vitest'
import { IPC } from './ipc'
import { SHARING_GUEST_METHODS } from './sharing-guest'
import { SHARING_HOST_METHODS } from './sharing-host'
import { LOCAL_ONLY_PUSH, PUSH_CHANNELS, REMOTE_POLICY, decodeArgs, encodeArgs, isRemoteChannel } from './remote'

const WINDOW_ONLY = ['openItem', 'openHome', 'paneCloseRequest', 'mobileDevicesChanged', 'mobileStatusChanged', 'appsChanged', 'botCreateProgress', 'engineInfoChanged', 'engineProgress', 'onboardingStateChanged', 'updateStateChanged', 'homebaseMoveProgress', 'homebaseVpsSetupChanged', 'homebaseMemoryChanged', 'homebaseVpsUpdateChanged', 'othersInboxChanged', 'vpsViewGo', 'sharingChanged', 'guestChanged', 'guestToolAsk', 'guestToolDone', 'guestMcpChanged', 'importStateChanged', 'openImport', 'appPrefsChanged', 'edgeStateChanged', 'edgeTarget']

describe('remote policy', () => {
  it('every IPC request key has a policy', () => {
    const pushKeys = new Set(Object.values(PUSH_CHANNELS))
    const missing = Object.keys(IPC).filter((k) => !pushKeys.has(k) && !WINDOW_ONLY.includes(k) && !REMOTE_POLICY[k])
    expect(missing).toEqual([])
  })

  it('no messaging channel calls: nothing named *Platform* or delivery targets, in IPC or the remote policy', () => {
    const names = [...Object.keys(IPC), ...Object.values(IPC), ...Object.keys(REMOTE_POLICY)]
    expect(names.filter((k) => /Platform|DeliveryTargets/.test(k))).toEqual([])
  })

  it('the language push reaches windows and phones', () => {
    expect(PUSH_CHANNELS.onLanguage).toBe('language')
    expect(IPC).toHaveProperty('language')
  })

  it('push channels point at real IPC keys', () => {
    for (const key of Object.values(PUSH_CHANNELS)) expect(IPC).toHaveProperty(key)
  })

  it("Anna's sensitive list is denied", () => {
    for (const k of ['vaultAdd', 'vaultSetAccess', 'vaultChangePassword', 'vaultRemove', 'adminSetEnvKey', 'adminDeleteEnvKey', 'login', 'signOut'])
      expect(REMOTE_POLICY[k], k).toBe('denied')
  })

  it('on-the-go actions are remote', () => {
    for (const k of ['restartServer', 'vaultOverview', 'adminEnvKeys'])
      expect(REMOTE_POLICY[k], k).toBe('remote')
  })

  it('the new inbox actions are remote', () => {
    for (const k of ['inboxSnooze', 'inboxCloseNoAnswer', 'inboxAnswerBlocked', 'inboxAnswerAsk', 'inboxRestartStuck', 'inboxReleaseStuck', 'inboxRunHere', 'inboxMoveHere', 'inboxTalk', 'inboxSay'])
      expect(REMOTE_POLICY[k], k).toBe('remote')
  })

  it('Mac-only is denied', () => {
    for (const k of ['revealInFinder', 'openExternalPath', 'pickFolder', 'paneCloseResult', 'skillCopy', 'skillArchive'])
      expect(REMOTE_POLICY[k], k).toBe('denied')
  })

  it('appsList is remote, the other apps calls stay denied', () => {
    expect(REMOTE_POLICY.appsList).toBe('remote')
    for (const k of Object.keys(REMOTE_POLICY).filter((k) => k.startsWith('apps') && k !== 'appsList')) expect(REMOTE_POLICY[k], k).toBe('denied')
  })

  it('projects are for the phone too', () => {
    for (const k of ['projects', 'projectItems', 'projectCreate', 'projectUpdate', 'projectRemove', 'projectLink', 'projectLeaveOut', 'projectTaskCreate', 'projectDecide', 'projectsSetEnabled']) expect(REMOTE_POLICY[k], k).toBe('remote')
    expect(PUSH_CHANNELS.onProjects).toBe('projectsChanged')
    // The folders are kept in the window of the computer.
    expect(REMOTE_POLICY.projectsImportFolders).toBe('denied')
    // They write to the documents.
    for (const k of ['projectFolder', 'projectTakeDoc']) expect(REMOTE_POLICY[k], k).toBe('denied')
  })

  it('the phone may move a job to the other machine', () => {
    expect(REMOTE_POLICY.cronMove).toBe('remote')
    expect(IPC.cronMove).toBe('nisso:cronMove')
  })

  it('openExternal and copyText are client', () => {
    expect(REMOTE_POLICY.openExternal).toBe('client')
    expect(REMOTE_POLICY.copyText).toBe('client')
  })

  it('no call of the bridge copies a file by its path, also not on a machine without a screen', () => {
    for (const k of ['chatUploadFile', 'chatForgetFile']) for (const headless of [true, false]) expect(isRemoteChannel(k, headless), k).toBe(false)
  })

  it('bot lifecycle writes are denied', () => {
    for (const k of ['botPause', 'botResume', 'botGatewayStart', 'botCreate', 'botDeletePreview', 'botDelete', 'botExport'])
      expect(REMOTE_POLICY[k], k).toBe('denied')
    expect(REMOTE_POLICY.botLifecycle).toBe('remote')
    expect(LOCAL_ONLY_PUSH).toContain('onBotCreateProgress')
    expect(REMOTE_POLICY.botCreateProgress).toBeUndefined()
  })

  it('engine actions are denied, engineInfo is remote', () => {
    expect(REMOTE_POLICY.engineInfo).toBe('remote')
    for (const k of ['engineInstall', 'engineInstallCancel', 'engineRestart', 'engineRetry', 'engineOpenLogs', 'engineNotices', 'engineUpgradeRetry'])
      expect(REMOTE_POLICY[k], k).toBe('denied')
    expect(LOCAL_ONLY_PUSH).toEqual(expect.arrayContaining(['onEngineInfo', 'onEngineProgress']))
  })

  it('home, move and hands controls are denied', () => {
    for (const k of ['homebaseInfo', 'homebaseAddVps', 'homebaseMove', 'homebaseResolveConflict', 'homebaseResetCorrupt', 'homebaseHandsStatus', 'homebaseHandsEnable', 'homebaseHandsRevoke', 'homebaseOpenRemoteLogin', 'homebaseDeleteResting', 'homebaseGuestView', 'homebaseVpsClaudeStatus', 'homebaseVpsClaudeLogin', 'homebaseVpsClaudeCancel', 'homebaseVpsClaudeCode', 'homebaseVpsClaudeOpen', 'homebaseOwnVps', 'homebasePeerReachable'])
      expect(REMOTE_POLICY[k], k).toBe('denied')
    expect(LOCAL_ONLY_PUSH).toContain('onHomebaseMoveProgress')
    expect(REMOTE_POLICY.homebaseMoveProgress).toBeUndefined()
  })

  it('setting up a VPS by chatting: reading, confirming, starting and cancelling are denied', () => {
    for (const k of ['homebaseVpsSetup', 'homebaseVpsSetupConfirm', 'homebaseVpsSetupStart', 'homebaseVpsSetupCancel']) expect(REMOTE_POLICY[k], k).toBe('denied')
    expect(LOCAL_ONLY_PUSH).toContain('onHomebaseVpsSetup')
    expect(Object.values(PUSH_CHANNELS)).not.toContain('homebaseVpsSetupChanged')
  })

  it('phone access is denied to every remote device, on a machine without a screen too', () => {
    for (const k of ['mobileStatus', 'mobileSetEnabled', 'mobileSetPublic', 'mobileDoorRetry', 'mobileAddressSeen', 'mobilePairStart', 'mobileDevices', 'mobileRevoke']) {
      expect(REMOTE_POLICY[k], k).toBe('denied')
      expect([isRemoteChannel(k), isRemoteChannel(k, true)], k).toEqual([false, false])
    }
    expect(LOCAL_ONLY_PUSH).toContain('onMobileStatus')
    expect(Object.values(PUSH_CHANNELS)).not.toContain('mobileStatusChanged')
  })

  it('onboarding methods are denied', () => {
    for (const k of ['onboardingState', 'onboardingAdvance', 'onboardingBack', 'onboardingProviders', 'onboardingSaveKey', 'onboardingFirstTask', 'onboardingRestart', 'onboardingCancel'])
      expect(REMOTE_POLICY[k], k).toBe('denied')
    expect(LOCAL_ONLY_PUSH).toContain('onOnboardingState')
    expect(REMOTE_POLICY.onboardingStateChanged).toBeUndefined()
  })

  it('the import is denied', () => {
    for (const k of ['importSources', 'importPickFolder', 'importScan', 'importHindsight', 'importStart', 'importCancel', 'importState']) expect(REMOTE_POLICY[k], k).toBe('denied')
    expect(LOCAL_ONLY_PUSH).toEqual(expect.arrayContaining(['onImportState', 'onOpenImport']))
    expect(REMOTE_POLICY.importStateChanged).toBeUndefined()
  })

  it('sharing is denied', () => {
    for (const k of ['sharingAvailable', ...SHARING_HOST_METHODS, ...SHARING_GUEST_METHODS]) expect(REMOTE_POLICY[k], k).toBe('denied')
    expect(LOCAL_ONLY_PUSH).toEqual(expect.arrayContaining(['onSharingChanged', 'onGuestChanged', 'onGuestToolAsk', 'onGuestToolDone', 'onGuestMcpChanged']))
    for (const k of ['sharingChanged', 'guestChanged', 'guestToolAsk', 'guestToolDone', 'guestMcpChanged']) expect(REMOTE_POLICY[k], k).toBeUndefined()
    for (const k of ['guestOwnMcp', 'guestLendMcp', 'guestForgetAlways', 'guestAnswerTool']) expect(SHARING_GUEST_METHODS, k).toContain(k)
  })

  it('dictation: the phone may transcribe; the switch is the own matter of the machine, so only a machine without a screen takes it', () => {
    for (const k of ['dictationState', 'dictationTranscribe', 'dictationMaySwitch']) expect(REMOTE_POLICY[k], k).toBe('remote')
    expect(PUSH_CHANNELS.onDictation).toBe('dictationChanged')
    expect(isRemoteChannel('dictationSetOn')).toBe(false)
    expect(isRemoteChannel('dictationSetOn', true)).toBe(true)
    // Nothing else opens up there.
    const more = Object.keys(REMOTE_POLICY).filter((k) => isRemoteChannel(k, true) && !isRemoteChannel(k))
    expect(more).toEqual(['dictationSetOn'])
  })

  it('isRemoteChannel is true only for remote', () => {
    expect(isRemoteChannel('inbox')).toBe(true)
    expect(isRemoteChannel('login')).toBe(false)
    expect(isRemoteChannel('copyText')).toBe(false)
    expect(isRemoteChannel('nope')).toBe(false)
  })

  it('bytes round-trip', () => {
    const out = decodeArgs(JSON.parse(JSON.stringify(encodeArgs([new Uint8Array([0, 255, 7]), 'x', { a: new Uint8Array([1]) }]))))
    expect(out).toEqual([new Uint8Array([0, 255, 7]), 'x', { a: new Uint8Array([1]) }])
  })
})

it('the update push is window-only (the phone has no update banner)', () => {
  expect(LOCAL_ONLY_PUSH).toContain('onUpdateState')
})

it('the edge windows are on the computer only', () => {
  for (const k of ['edgeState', 'edgeToggle', 'edgeClose', 'edgeTabHeight', 'edgeDrag', 'edgeOpenInApp']) expect(REMOTE_POLICY[k], k).toBe('denied')
})
