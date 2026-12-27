// Files on support cases.
const messages = {
  supportFiles: {
    title: 'Files',
    empty: 'No files on this case.',
    loadFailed: 'The files could not load',
    open: 'Open {name}',
    openFailed: 'The file did not open. Try again.',
    staffOnly: 'Staff only',
    add: 'Add a file',
    file: 'File',
    hint: 'A JPG or PNG image, or a PDF, up to 10 MB.',
    note: 'Message with the file (optional)',
    staffOnlyChoice: 'For staff only. The customer will not see the file or the message.',
    send: 'Send to customer',
    save: 'Save for staff',
    sending: 'Sending',
    cancel: 'Cancel',
    sent: 'File added',
    errors: {
      missing: 'Choose a file first.',
      forbidden: 'You do not have permission to add files to this case.',
      failed: 'The file was not added. Try again.',
      support_file_type_not_allowed: 'Only JPG, PNG and PDF files can be added.',
      support_file_too_large: 'This file is empty or larger than 10 MB. Choose another one.',
      support_file_name_invalid: 'This file name cannot be used. Rename the file and add it again.',
      support_file_limit_reached: 'This case already has as many files as it can hold.',
      support_file_case_closed: 'This case is closed. Reopen it to add a file.',
      idempotency_key_conflict: 'This was already sent. Reload the case to see it.',
    },
  },
};

export default messages;
