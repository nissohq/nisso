import { useT } from '../i18n/I18nProvider'
import { usePrimaryBot } from '../hooks/usePrimaryBot'
import { AllConversations } from './AllConversations'
import { Conversation } from './Conversation'
import { isHosted } from './platform'
import { goBack, pushRoute, replaceRoute, type MobileRoute } from './routes'

type ChatRoute = Extract<MobileRoute, { tab: 'chat' }>
interface Props {
  route: ChatRoute
  resumeKey: number
}

/** `#/chat` = all conversations, `#/chat/<bot>/<id|new[/<project>]>` = one conversation. Both cover the whole screen. */
export function ChatScreen({ route, resumeKey }: Props) {
  const { t } = useT()
  const primaryBot = usePrimaryBot()
  const back = (): void => goBack({ tab: 'home' })
  if (!route.profile && !route.session)
    return (
      <AllConversations
        resumeKey={resumeKey}
        {...(isHosted() ? { onNew: () => pushRoute({ tab: 'chat', profile: primaryBot }) } : { onBack: back })}
        onOpen={(session, profile) => pushRoute({ tab: 'chat', profile, session })}
      />
    )
  const profile = route.profile ?? 'default'
  return (
    <Conversation
      profile={profile}
      session={route.session}
      resumeKey={resumeKey}
      backLabel={t('mobile.back')}
      onBack={back}
      onCreated={(session) => replaceRoute({ tab: 'chat', profile, session })}
      onPickBot={(p) => replaceRoute({ tab: 'chat', profile: p, ...(route.project && { project: route.project }) })}
      project={route.project}
      onProject={(id) => replaceRoute({ tab: 'chat', profile, ...(id && { project: id }) })}
    />
  )
}
