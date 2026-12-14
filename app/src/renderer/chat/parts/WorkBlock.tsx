import { ReasoningPart } from './ReasoningPart'
import { AssistantTextPart } from './TextPart'
import { ToolCard } from './ToolCard'

/** The work of one turn in order: thinking, tool calls and the commentary between them. */
export function WorkBlock({ parts, running }: { parts: readonly any[]; running: boolean }) {
  return (
    <div className="work-block">
      {parts.map((p, i) =>
        p.type === 'tool-call' ? (
          <ToolCard
            key={p.toolCallId}
            toolName={p.toolName}
            args={p.args}
            result={p.result}
            isError={p.isError}
            artifact={p.artifact}
            running={running && p.result === undefined}
          />
        ) : p.type === 'reasoning' ? (
          <ReasoningPart key={i} text={p.text} />
        ) : (
          <AssistantTextPart key={i} text={p.text} running={running} />
        )
      )}
    </div>
  )
}
