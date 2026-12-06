/** Should a url pushed by main overwrite the URL bar? Only when the user has NOT typed something of their own into it (#780): the old rule "not while focused" lost the
 *  first navigation of a blank tab (submit → blur resets the bar to '' → the input is refocused → the url event was skipped → '' stayed; ledger #405 F1). */
export function shouldSyncUrlBar(o: { force: boolean; focused: boolean; dirty: boolean }): boolean {
  return o.force || !o.focused || !o.dirty;
}
