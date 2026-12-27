#!/usr/bin/env ruby
# frozen_string_literal: true

# Injects the CI-only FieldOps iOS Simulator XCUITest target and native
# announcement observer into the generated Expo prebuild Xcode project.
# Never modifies checked-in app sources; operates only on the ephemeral ios/ tree.

require 'fileutils'
require 'optparse'
require 'rexml/document'
require 'xcodeproj'

options = {
  min_ios: '17.0',
  target_name: 'FieldOpsIosA11yUITests'
}

OptionParser.new do |opts|
  opts.on('--ios-dir PATH', 'Path to generated ios/ directory') { |v| options[:ios_dir] = v }
  opts.on('--swift-test PATH', 'Path to XCUITest Swift file') { |v| options[:swift_test] = v }
  opts.on('--objc-observer PATH', 'Path to Objective-C observer file') { |v| options[:objc_observer] = v }
  opts.on('--bundle-id ID', 'App bundle identifier') { |v| options[:bundle_id] = v }
  opts.on('--target-name NAME', 'UI test target name') { |v| options[:target_name] = v }
  opts.on('--min-ios VERSION', 'Minimum iOS deployment target') { |v| options[:min_ios] = v }
end.parse!

%i[ios_dir swift_test objc_observer bundle_id].each do |key|
  value = options[key]
  raise ArgumentError, "Missing required option --#{key.to_s.tr('_', '-')}" if value.nil? || value.strip.empty?
end

ios_dir = File.expand_path(options[:ios_dir])
swift_source = File.expand_path(options[:swift_test])
objc_source = File.expand_path(options[:objc_observer])
raise "Swift test source not found: #{swift_source}" unless File.file?(swift_source)
raise "ObjC observer source not found: #{objc_source}" unless File.file?(objc_source)

xcodeproj_path = Dir.glob(File.join(ios_dir, '*.xcodeproj')).first
raise "No .xcodeproj found under #{ios_dir}" if xcodeproj_path.nil?

project = Xcodeproj::Project.open(xcodeproj_path)
app_target = project.targets.find { |t| t.product_type == 'com.apple.product-type.application' }
raise "No application target found in #{xcodeproj_path}" if app_target.nil?

app_name = app_target.name
test_target_name = options[:target_name]
bundle_id = options[:bundle_id]

# 1. Attach CI-only native RCTAccessibilityManager observer to the app target.
app_source_dir = File.join(ios_dir, app_name)
raise "Application source directory not found: #{app_source_dir}" unless Dir.exist?(app_source_dir)

observer_dest = File.join(app_source_dir, File.basename(objc_source))
FileUtils.cp(objc_source, observer_dest)

app_group = project.main_group[app_name] || project.main_group.new_group(app_name, app_name)
# Expo can leave the existing app group without a path. The source file is
# copied beneath the generated app directory, so keep the Xcode reference
# relative to that directory instead of the project root.
app_group.path = app_name if app_group.path.nil? || app_group.path.empty?
observer_ref = app_group.files.find { |f| f.path == File.basename(objc_source) } ||
               app_group.new_file(File.basename(objc_source))
unless app_target.source_build_phase.files_references.include?(observer_ref)
  app_target.source_build_phase.add_file_reference(observer_ref)
end

# 2. Ensure Release simulator builds use ad-hoc signing (no Apple Developer certificate required).
app_target.build_configurations.each do |config|
  config.build_settings['CODE_SIGNING_ALLOWED'] = 'YES'
  config.build_settings['CODE_SIGNING_REQUIRED'] = 'NO'
  config.build_settings['CODE_SIGN_IDENTITY'] = '-'
  config.build_settings['DEVELOPMENT_TEAM'] = ''
  config.build_settings['PRODUCT_BUNDLE_IDENTIFIER'] = bundle_id
end

# 3. Create or recreate the UI testing bundle target.
existing = project.targets.find { |t| t.name == test_target_name }
if existing
  project.root_object.attributes['TargetAttributes']&.delete(existing.uuid)
  existing.remove_from_project
end

test_source_dir = File.join(ios_dir, test_target_name)
FileUtils.mkdir_p(test_source_dir)
swift_dest = File.join(test_source_dir, File.basename(swift_source))
FileUtils.cp(swift_source, swift_dest)

test_target = project.new_target(:ui_test_bundle, test_target_name, :ios, options[:min_ios])
test_target.add_dependency(app_target)

project.root_object.attributes['TargetAttributes'] ||= {}
project.root_object.attributes['TargetAttributes'][test_target.uuid] = {
  'TestTargetID' => app_target.uuid
}

test_group = project.main_group[test_target_name] || project.main_group.new_group(test_target_name, test_target_name)
swift_ref = test_group.files.find { |f| f.path == File.basename(swift_source) } ||
            test_group.new_file(File.basename(swift_source))
test_target.source_build_phase.add_file_reference(swift_ref)

test_target.build_configurations.each do |config|
  config.build_settings['PRODUCT_NAME'] = '$(TARGET_NAME)'
  config.build_settings['PRODUCT_MODULE_NAME'] = test_target_name
  config.build_settings['WRAPPER_EXTENSION'] = 'xctest'
  config.build_settings['USES_XCTRUNNER'] = 'YES'
  config.build_settings['BUNDLE_LOADER'] = ''
  config.build_settings['SWIFT_VERSION'] = '5.0'
  config.build_settings['GENERATE_INFOPLIST_FILE'] = 'YES'
  config.build_settings['MARKETING_VERSION'] = '1.0'
  config.build_settings['CURRENT_PROJECT_VERSION'] = '1'
  config.build_settings['IPHONEOS_DEPLOYMENT_TARGET'] = options[:min_ios]
  config.build_settings['TEST_TARGET_NAME'] = app_name
  config.build_settings['PRODUCT_BUNDLE_IDENTIFIER'] = "#{bundle_id}.uitests"
  config.build_settings['CODE_SIGNING_ALLOWED'] = 'YES'
  config.build_settings['CODE_SIGNING_REQUIRED'] = 'NO'
  config.build_settings['CODE_SIGN_IDENTITY'] = '-'
  config.build_settings['DEVELOPMENT_TEAM'] = ''
  config.build_settings['TARGETED_DEVICE_FAMILY'] = '1,2'
  config.build_settings['LD_RUNPATH_SEARCH_PATHS'] = [
    '$(inherited)',
    '@executable_path/Frameworks',
    '@loader_path/Frameworks'
  ]
end

project.save

# 4. Wire the UI test target into the shared scheme so xcodebuild test runs it.
scheme_path = File.join(xcodeproj_path, 'xcshareddata', 'xcschemes', "#{app_name}.xcscheme")
raise "Shared scheme not found at #{scheme_path}" unless File.file?(scheme_path)

doc = REXML::Document.new(File.read(scheme_path))
test_action = doc.elements['Scheme/TestAction']
raise "TestAction missing in #{scheme_path}" if test_action.nil?

test_action.attributes['buildConfiguration'] = 'Release'
testables = test_action.elements['Testables'] || test_action.add_element('Testables')
testables.elements.each('TestableReference') do |ref|
  buildable = ref.elements['BuildableReference']
  testables.delete_element(ref) if buildable && buildable.attributes['BlueprintName'] == test_target_name
end

testable_ref = testables.add_element('TestableReference', 'skipped' => 'NO')
testable_ref.add_element(
  'BuildableReference',
  'BuildableIdentifier' => 'primary',
  'BlueprintIdentifier' => test_target.uuid,
  'BuildableName' => "#{test_target_name}.xctest",
  'BlueprintName' => test_target_name,
  'ReferencedContainer' => "container:#{File.basename(xcodeproj_path)}"
)

File.write(scheme_path, doc.to_s)
puts "Configured XCUITest target #{test_target_name} for #{app_name} (#{bundle_id}, iOS #{options[:min_ios]}+)"
