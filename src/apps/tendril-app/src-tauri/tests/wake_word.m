#import "voice.m"
int main(void) {
 @autoreleasepool {
    assert(!interruption(@"Let me check", @"Let me check the deployment."));
    assert(!interruption(@"CHECK the deployment", @"Let me check the deployment."));
    assert([interruption(@"Let me check, wait a second", @"Let me check the deployment.") isEqual:@"wait a second"]);
    assert([interruption(@"Stop.", @"Let me check the deployment.") isEqual:@"Stop"]);
    assert([interruption(@"I want to ask", @"I am listening.") isEqual:@"I want to ask"]);
    assert(pauseMillis(@"Are the builds ready?") == 1500);
    assert(pauseMillis(@"Check the builds and...") == 2600);
    assert(pauseMillis(@"I'm thinking um") == 2600);
    assert(!wakeQuestion(@"Forge is running"));
    assert(!wakeQuestion(@"Hey forget about it"));
    assert(!wakeQuestion(@"They forge things"));
    assert([wakeQuestion(@"Hey Forge! ") isEqual:@""]);
    assert([wakeQuestion(@"private speech. Hey, Forge, check PRs.") isEqual:@"check PRs."]);
    assert([wakeQuestion(@"hey forge no HEY FORGE: hello") isEqual:@"hello"]);
    assert([wakeQuestion(@"HeyForge how are you") isEqual:@"how are you"]);
 }
}
