/** Window event that opens the New bot wizard from anywhere (list buttons, the "Details" toast of a background create). */
export const OPEN_BOT_CREATE_EVENT = 'nisso:open-bot-create'

export const openBotCreate = (): void => void window.dispatchEvent(new CustomEvent(OPEN_BOT_CREATE_EVENT))
