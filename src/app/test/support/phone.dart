import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';

const s21Size = Size(1080, 2340);

void usePhone(WidgetTester tester) {
  tester.view.physicalSize = s21Size;
  tester.view.devicePixelRatio = 3.0;
  addTearDown(tester.view.reset);
}

void useTallPhone(WidgetTester tester) {
  tester.view.physicalSize = const Size(1080, 7200);
  tester.view.devicePixelRatio = 3.0;
  addTearDown(tester.view.reset);
}
