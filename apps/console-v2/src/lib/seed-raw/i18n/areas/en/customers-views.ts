// List views, joined columns and drawer copy of the customer screens (clients, senders, recipients).
const messages = {
  customerViews: {
    all: 'All',
    notActive: 'Not active',
    empty: 'Nothing in this view',
    clients: {
      label: 'Client views',
      contractEnding: 'Contract ending',
      contractEnded: 'Contract ended',
      endsSoon: 'Ends soon',
      ended: 'Ended',
      openEnded: 'No end date',
      activeShipments: 'Active shipments',
      senders: 'Senders',
      recipients: 'Recipients',
      deliveryWindowStart: 'Delivery window start',
      deliveryWindowEnd: 'Delivery window end',
    },
    senders: {
      label: 'Sender views',
      createdBySystem: 'Created by system',
      createdBy: 'Created by',
      system: 'System',
      person: 'A person',
      systemDetail: 'System, when the first shipment arrived',
      recreate: 'Recreate if deleted',
      activeShipments: 'Active shipments',
      lastShipment: 'Last shipment',
    },
    recipients: {
      label: 'Recipient views',
      phoneProblem: 'Phone problem',
      phoneCheck: 'Phone check',
      quietHours: 'Quiet hours',
      quietRange: '{from} to {to}',
      quietFrom: 'From {from}',
      quietTo: 'Until {to}',
      quietNone: 'None',
    },
  },
};
export default messages;
