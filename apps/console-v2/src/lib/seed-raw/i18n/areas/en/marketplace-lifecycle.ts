// Taking an award back, and changing or ending a marketplace contract.
const messages = {
  marketplaceContracts: {
    terms: {
      endedBy: 'Ended by',
      endedByStaff: 'Our staff',
      endReason: 'Why it ended',
    },
    milestones: {
      ended: 'Contract ended early',
    },
    withdrawAward: {
      open: 'Take back award',
      title: 'Take back this award?',
      note: '{name} can no longer accept it. The request opens again for offers, and the partner sees your reason.',
      confirm: 'Take back award',
      done: 'Award taken back.',
    },
    end: {
      open: 'End contract',
      title: 'End this contract?',
      note: 'Unfinished work is cancelled and nothing is paid. This cannot be undone. The other company sees your reason.',
      confirm: 'End contract',
      done: 'Contract ended.',
      disputed: 'A dispute is open. The contract can end once it is closed.',
    },
    change: {
      open: 'Ask for a change',
      title: 'Ask for a change',
      note: 'The contract stays as it is until the other company agrees.',
      confirm: 'Send',
      now: 'Now {amount}',
      reason: 'Reason, shown to the other company',
      done: 'Sent. Waiting for the other company.',
      pending: 'Change waiting for an answer',
      waiting: 'Waiting for the other company to answer.',
      asked: '{name} asks for a change.',
      price: 'Price: from {from} to {to}',
      priceNew: 'Price: {to}',
      approve: 'Agree',
      reject: 'Decline',
      withdraw: 'Take back',
      answered: {
        approve: 'Contract changed.',
        reject: 'Change declined.',
        withdraw: 'Change taken back.',
      },
    },
    errors: {
      reason_required: 'Write a reason.',
      amount_invalid: 'This price is not valid. It must be above zero.',
      change_empty: 'Change the price or the notes first.',
      contract_not_active: 'This contract is not running any more, so it cannot be changed or ended.',
      change_already_pending: 'Another change is waiting for an answer. Finish that one first.',
      change_not_pending: 'This change was already answered or replaced. Look at the contract again.',
      change_not_yours_to_answer: 'This answer belongs to the other company.',
      award_not_found: 'We could not find this award.',
      award_not_pending: 'The partner already answered this award, so it cannot be taken back.',
    },
  },
  marketplaceRequests: {
    join: {
      declined: 'Your last application was declined. You can send a new one.',
    },
    history: {
      awardWithdrawn: 'Award to {name} taken back',
    },
    status: {
      contract: {
        materialized: 'Ready to start',
      },
    },
    errors: {
      offer_not_open: 'This offer was withdrawn, answered or ran out. The partner can send a new one.',
      amount_invalid: 'This price is not valid. It must be above zero.',
      award_changed:
        'This award changed while you were looking at it. Close this window and check the price again.',
      request_not_publishable:
        'Only a draft can be posted. Reload the page to see where this request stands.',
      work_package_not_open: 'This work is finished or cancelled.',
      participant_suspended: 'Your company is suspended as a partner. Contact support to continue.',
      participant_rejected: 'Your company was declined as a partner. Contact support to continue.',
      participant_not_approved: 'Your company is still waiting for approval.',
    },
  },
  networkLabels: {
    marketplace_award_status: {
      revoked: 'Taken back',
    },
    marketplace_event_type: {
      award: {
        withdrawn: 'Award taken back',
      },
      contract: {
        terminated: 'Contract ended',
        change_proposed: 'Contract change asked',
        change_accepted: 'Contract change agreed',
        change_rejected: 'Contract change declined',
        change_withdrawn: 'Contract change taken back',
        change_lapsed: 'Contract change closed, work finished',
      },
    },
  },
};

export default messages;
