# Day

The events of one day from the phone's calendar, read with the generated `expo-calendar` bindings in `src/calendar.blood`. The app asks for access after a tap on **Open my calendar**, and never writes.

## Run the simulated tests

From the repository root, with dependencies installed:

```sh
node packages/blood-native/bin/blood-native.mjs test --project examples/day
```

The tests use made-up events. They cover a refused request, an empty day, all-day events on iOS and Android in several time zones, events that pass midnight, and days with 23 and 25 hours.

## Run on a phone

Install workspace dependencies once from the repository root:

```sh
npm install
```

Then build the example from its own folder:

```sh
cd examples/day
npx expo run:ios
npx expo run:android
```

An event longer than a week can be missing on Android. In the browser preview there is no calendar, so the app says that the module is unavailable.
