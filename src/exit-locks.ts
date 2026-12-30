export class ExitLocks {
  private readonly positions = new Set<string>();
  private readonly wallets = new Set<string>();

  tryRun(position: string, wallet: string, run: () => Promise<void>): Promise<void> | null {
    if (this.positions.has(position) || this.wallets.has(wallet)) return null;
    this.positions.add(position);
    this.wallets.add(wallet);
    return Promise.resolve().then(run).finally(() => {
      this.positions.delete(position);
      this.wallets.delete(wallet);
    });
  }
}
