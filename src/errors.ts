export class CslSnapshotError extends Error {
  constructor(
    public kind: 'parse' | 'shape' | 'total-mismatch' | 'sharp-drop' | 'source-drop',
    message: string,
  ) {
    super(message);
    this.name = 'CslSnapshotError';
  }
}
