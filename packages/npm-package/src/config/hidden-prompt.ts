import { emitKeypressEvents } from 'node:readline';

export type HiddenPromptInput = NodeJS.ReadStream;

export async function promptHiddenApiKey(
  input: HiddenPromptInput = process.stdin,
  output: Pick<NodeJS.WriteStream, 'write'> = process.stderr
): Promise<string> {
  if (!input.isTTY || !input.setRawMode) {
    throw new Error(
      'API key entry requires an interactive terminal; CI must use GEMINI_API_KEY or GOOGLE_API_KEY.'
    );
  }

  emitKeypressEvents(input);
  const wasRaw = input.isRaw;
  output.write('Gemini API key (input hidden): ');
  input.setRawMode(true);

  return new Promise<string>((resolve, reject) => {
    let value = '';
    const cleanup = () => {
      input.removeListener('keypress', onKeypress);
      input.removeListener('error', onError);
      input.removeListener('close', onClose);
      input.setRawMode(Boolean(wasRaw));
      input.pause();
      output.write('\n');
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onClose = () => {
      cleanup();
      reject(new Error('API key input stream closed before entry completed.'));
    };
    const onKeypress = (character: string | undefined, key: { name?: string; ctrl?: boolean }) => {
      if (key.ctrl && key.name === 'c') {
        cleanup();
        reject(new Error('API key entry cancelled.'));
        return;
      }
      if (key.name === 'return' || key.name === 'enter' || character === '\r' || character === '\n') {
        cleanup();
        resolve(value);
        return;
      }
      if (key.name === 'backspace' || key.name === 'delete') {
        value = value.slice(0, -1);
        return;
      }
      if (character && !key.ctrl && !key.name?.startsWith('arrow')) {
        value += character;
      }
    };
    input.on('keypress', onKeypress);
    input.once('error', onError);
    input.once('close', onClose);
    input.resume();
  });
}
