const messages = {
  fieldOperations: {
    assign: {
      who: 'Assign to',
      driverMode: 'Our driver',
      partnerMode: 'Partner',
      driver: 'Driver',
      vehicle: 'Vehicle',
      partner: 'Partner',
      choose: 'Choose…',
      noVehicle: 'No vehicle',
      noDrivers: 'No active driver to choose.',
      noPartners: 'No approved partner to choose.',
      reason: 'Reason for the change',
      submit: 'Assign',
      unnamed: 'Unnamed',
      choicesFailed: 'Drivers, vehicles and partners did not load.',
      choicesDenied: 'You do not have permission to assign pickups.',
      noOrganization: 'Choose an organization first.',
      done: 'Assigned to {name}',
      confirmed: 'Assignment confirmed',
      someFailed: '{done} of {total} waves assigned. {reason}',
      errors: {
        driver_required: 'Choose a driver.',
        partner_required: 'Choose a partner.',
        reason_required: 'Enter why the wave moves to a partner.',
        partner_disabled: 'Your pickup policy does not allow partners.',
        capacity: 'The wave has more boxes than this choice can carry.',
        driver_unavailable: 'This driver is no longer active. Choose another.',
        vehicle_unavailable: 'This vehicle is no longer active. Choose another.',
        closed: 'This wave is already closed.',
        denied: 'You do not have permission to assign this wave.',
        unconfirmed: 'The change was sent but not confirmed. Refresh the list to check it.',
        failed: 'The wave was not assigned. Try again.',
      },
    },
    proposal: {
      title: 'Driver asks for a new delivery date',
      date: 'Proposed date: {date}',
      accept: 'Accept new date',
      accepted: 'Delivery moved to {date}',
      errors: {
        denied: 'You do not have permission to move this delivery.',
        conflict: 'The stop or the proposal has changed. Refresh the queue.',
        failed: 'The delivery was not moved. Try again.',
      },
    },
    routePlans: {
      selectAll: 'Select all shipments',
    },
  },
};

export default messages;
