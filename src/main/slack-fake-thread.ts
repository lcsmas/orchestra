// Test helper (#815): a fake Slack conversation store — what `conversations.replies` / `.history` would answer, and a record of every call
// the code under test made to it. Not imported by the app.
import type { SlackThreadMessage } from '../shared/slack-thread-prompt.ts';

export class FakeSlackThreads {
  readonly reads: { channel: string; threadTs?: string; dm: boolean }[] = [];
  private byKey = new Map<string, SlackThreadMessage[]>();
  fail = false;
  set(channel: string, threadTs: string | undefined, messages: SlackThreadMessage[]): void {
    this.byKey.set(`${channel}|${threadTs ?? ''}`, messages);
  }
  fetchThread = async (p: { channel: string; threadTs?: string; dm: boolean }): Promise<SlackThreadMessage[]> => {
    this.reads.push(p);
    if (this.fail) throw new Error('ratelimited');
    return [...(this.byKey.get(`${p.channel}|${p.threadTs ?? ''}`) ?? [])];
  };
}
