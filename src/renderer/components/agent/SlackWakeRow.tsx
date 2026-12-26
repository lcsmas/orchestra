// The turn a Slack écoute started (#1079): who wrote, where, and what — never the fenced prompt the agent got. Same row live and on reload (parsed from the turn text).
import React from 'react';
import { MarkdownView } from './MarkdownView';
import { SlackLogo } from '../SlackLogo';
import { useStore } from '../../store';
import { wakePlace } from '../../../shared/slack-listening-view';
import { slackToMarkdown } from '../../../shared/slack-mrkdwn';

interface Message {
  author: string;
  place: string;
  ts: string;
  text: string;
}

/** A Slack ts (`1700000001.000100`) as the reader's local HH:MM. */
function clock(ts: string): string {
  const d = new Date(Number(ts) * 1000);
  return Number.isNaN(d.getTime()) ? '' : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function SlackWakeRowImpl({ messages }: { messages: Message[] }) {
  const names = useStore((s) => s.slackChannelNames);
  return (
    <div className="se-wake" data-se-wake="1">
      {messages.map((m) => {
        const place = wakePlace(m.place, names);
        return (
          <div className="se-wake-msg" key={m.ts} data-se-wake-msg={m.ts}>
            <div className="se-wake-head">
              <SlackLogo down={false} />
              <span className="se-wake-author">{m.author}</span>
              <span className="se-wake-place">
                {place.link ? (
                  <a
                    href={place.link}
                    onClick={(e) => {
                      e.preventDefault();
                      void window.orchestra.openExternal(place.link!);
                    }}
                  >
                    {place.text}
                  </a>
                ) : (
                  place.text
                )}{' '}
                · {clock(m.ts)}
              </span>
            </div>
            <div className="se-wake-text av-md">
              <MarkdownView text={slackToMarkdown(m.text)} done />
            </div>
          </div>
        );
      })}
    </div>
  );
}

export const SlackWakeRow = React.memo(SlackWakeRowImpl, (a, b) => a.messages.length === b.messages.length && a.messages.every((m, i) => m.ts === b.messages[i].ts && m.text === b.messages[i].text));
