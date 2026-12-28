// Remaining shared Console V2 components localization (#302).

const messages = {
  componentsRemaining: {
    weekdays: {
      mon: 'Mon',
      tue: 'Tue',
      wed: 'Wed',
      thu: 'Thu',
      fri: 'Fri',
      sat: 'Sat',
      sun: 'Sun',
    },
    capacityGauge: {
      defaultLabel: 'Capacity',
      valueText: '{used} of {total} used ({pct}%)',
    },
    coverageHeatmap: {
      gridLabel: 'Coverage by day and hour',
      cellLabel: '{day} {hour}:00 · {pct}% saturation',
    },
    errorBoundary: {
      title: 'Something went wrong',
      fallbackMessage: 'An unexpected error occurred. The team has been notified.',
      referenceLabel: 'Reference:',
      tryAgain: 'Try again',
    },
    kvGrid: {
      clickToEdit: 'Click to edit',
    },
    maintenanceCalendar: {
      gridLabel: 'Maintenance window schedule, 7 days by 24 hours',
      windowAria: '{title}, {range}',
    },
    mapBackdrop: {
      operatorMessage: {
        invalidBounds: 'Set a valid default map area before opening the map.',
        proprietaryProvider: 'Use an approved free/open map provider before opening this map.',
        attributionRequired: 'Show the required OpenStreetMap attribution before opening this map.',
        secureTileSource: 'Use an approved secure map tile source before opening this map.',
        validTileSource: 'Set a valid map tile source before opening this map.',
        checkMapSetup: 'Check the map setup before opening this map.',
      },
    },
    modal: {
      defaultTitle: 'Dialog',
    },
    timelineLog: {
      labelsNotConfigured: 'Timeline labels are not configured.',
      eventDetails: '{type} details',
      buckets: {
        today: 'Today',
        yesterday: 'Yesterday',
        this_week: 'This week',
        earlier: 'Earlier',
      },
    },
  },
};

export default messages;
