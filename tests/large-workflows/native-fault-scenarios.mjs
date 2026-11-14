export const nativeFaultScenarios = [
  {
    name: 'host-permissions',
    title: 'native spill and partial row-map failures keep the previous sorted view',
    faults: [['sort-spill', 'permission', 0], ['sort-spill', 'quota', 0],
      ['sort-rows', 'disk-full', 515], ['sort-rows', 'permission', 515]],
  },
  {
    name: 'bounded-writes',
    title: 'bounded native quota and partial row-map failures keep the previous sorted view',
    // ExFAT cannot enforce mkdir(0500); the original host-permissions case remains separate.
    faults: [['sort-spill', 'quota', 0], ['sort-rows', 'disk-full', 515], ['sort-rows', 'permission', 515]],
  },
  {
    name: 'bounded-permissions',
    title: 'bounded OS permission failure keeps the previous sorted view',
    faults: [['sort-spill', 'permission-path', 0]],
  },
];
