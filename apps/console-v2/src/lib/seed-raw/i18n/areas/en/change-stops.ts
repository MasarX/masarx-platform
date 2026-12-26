// Cancelling and returning, when a client or a sender asks for it in the portal.
const messages = {
  changeStops: {
    types: { cancel: 'Cancel shipment', return: 'Return shipment' },
    client: 'Client, in the portal',
    why: 'Why they ask',
    noReason: 'No reason given.',
    effect: {
      cancel: 'Approving cancels the shipment.',
      return: 'Approving creates a return shipment to the sender.',
    },
    done: {
      cancel: 'Approved. The shipment is cancelled.',
      return: 'Approved. The return is created.',
    },
    refusal: {
      shipment_write_required:
        'You can reject this request, but only someone who may change shipments can approve it.',
      shipment_status_not_allowed: 'The shipment has moved on, so this is no longer possible.',
      shipment_delete_window_expired: 'The time to cancel this shipment has passed.',
      shipment_return_already_open: 'This shipment already has an open return.',
      shipment_return_already_completed: 'This shipment has already been returned.',
      operation_not_finished: 'The change has not finished. The request is still open; try again soon.',
      request_closed: 'This request was closed without a decision, so it can no longer be decided.',
    },
  },
};
export default messages;
