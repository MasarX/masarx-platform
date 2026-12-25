// Account page: data export, support visits and closing the account.

const messages = {
  platformAccount: {
    eyebrow: 'Platform',
    title: 'Account',
    tenantOnly: 'This page is for members of an organization.',
    loadFailed: 'The account could not be loaded',
    export: {
      title: 'Your data',
      rows: {
        zero: 'No rows',
        one: '1 row',
        two: '2 rows',
        few: '{count} rows',
        many: '{count} rows',
        other: '{count} rows',
      },
      downloadAll: 'Download all',
      downloadCsv: 'Download CSV',
      downloadCsvFor: 'Download {name} as CSV',
      progress: 'Preparing {name}: {done} of {total}',
      cancel: 'Cancel',
      cancelled: 'Download cancelled',
      failed: '{name} could not be downloaded. No file was saved. Try again.',
      done: 'Download ready',
      last: 'Last download: {when}',
      needsManage: 'Ask an administrator to download data or close the account.',
    },
    datasets: {
      organization: 'Organization',
      users: 'Users',
      clients: 'Clients',
      senders: 'Senders',
      recipients: 'Recipients',
      addresses: 'Addresses',
      shipments: 'Shipments',
      scan_events: 'Scans',
      tasks: 'Tasks',
      route_runs: 'Route runs',
      support_cases: 'Support cases',
      billing_invoices: 'Invoices',
    },
    support: {
      title: 'Support access',
      none: 'MasarX support has not opened this account.',
    },
    close: {
      title: 'Close account',
      hint: {
        zero: 'The account closes at once, so download your data first.',
        one: 'The account stays open for 1 day, so you can download your data or change your mind.',
        two: 'The account stays open for 2 days, so you can download your data or change your mind.',
        few: 'The account stays open for {count} days, so you can download your data or change your mind.',
        many: 'The account stays open for {count} days, so you can download your data or change your mind.',
        other: 'The account stays open for {count} days, so you can download your data or change your mind.',
      },
      action: 'Close account',
      closing: 'This account closes on {date}.',
      keep: 'Keep my account',
      keepHint: 'The account stays open and nothing changes.',
      scheduled: 'The account is scheduled to close',
      kept: 'The account stays open',
    },
  },
};

export default messages;
