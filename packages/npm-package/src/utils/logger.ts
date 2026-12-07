import pc from 'picocolors';
import { FileDiscoveryResult } from '@anti-slop/shared';

export const logger = {
  banner() {
    console.error(
      pc.bold(pc.cyan('\n🛡️  AntiSlop.dev')) +
      pc.dim(' — AI Slop Detection & Auto-Remediation Platform\n')
    );
  },

  info(message: string) {
    console.error(pc.blue('ℹ') + ' ' + message);
  },

  success(message: string) {
    console.error(pc.green('✔') + ' ' + pc.bold(message));
  },

  warn(message: string) {
    console.error(pc.yellow('⚠') + ' ' + message);
  },

  error(message: string) {
    console.error(pc.red('✖') + ' ' + pc.bold(message));
  },

  printDiscoverySummary(result: FileDiscoveryResult, concurrency: number) {
    console.error(pc.bold(pc.underline('Stage 1: Workspace Discovery & Scheduling')));
    console.error(
      `  • Files matched:    ${pc.green(pc.bold(result.totalCount.toString()))} files`
    );
    console.error(
      `  • Files ignored:    ${pc.dim(result.ignoredCount.toString())} (via .gitignore / ignore rules)`
    );
    console.error(
      `  • Discovery time:   ${pc.cyan(result.durationMs.toString() + 'ms')}`
    );
    console.error(
      `  • Worker threads:   ${pc.magenta(concurrency.toString())} concurrent workers`
    );

    if (Object.keys(result.extensionBreakdown).length > 0) {
        console.error(`  • Breakdown by extension:`);
      for (const [ext, count] of Object.entries(result.extensionBreakdown)) {
        console.error(`      ${pc.dim(ext.padEnd(8))} ${pc.bold(count.toString())}`);
      }
    }
    console.error('');
  },
};
