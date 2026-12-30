import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:codock_starter_flutter/main.dart';

void main() {
  testWidgets('CodockHelloApp renders Hello, Codock! widget', (WidgetTester tester) async {
    await tester.pumpWidget(const CodockHelloApp());
    expect(find.text('Hello, Codock!'), findsOneWidget);
    expect(find.byKey(const Key('codock-greeting')), findsOneWidget);
    debugPrint('[FLUTTER_WIDGET_VERIFIED] Hello, Codock!');
  });
}
