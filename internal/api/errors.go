package api

import (
	"errors"
	"fmt"
)

type Error struct {
	Status     int
	Message    string
	Code       string
	RetryAfter int
}

func (e *Error) Error() string {
	return fmt.Sprintf("%d %s", e.Status, e.Message)
}

func Fail(status int, message string) error {
	return &Error{Status: status, Message: message}
}

const (
	MessageInvalidFields   = "Check the fields and try again."
	MessageTooLarge        = "Request too large."
	MessageSignIn          = "Sign in to continue."
	MessageChooseProfile   = "Choose a profile to continue."
	MessageProfileGone     = "This profile is not available on this device."
	MessageProfileChanged  = "The active profile changed. Choose your profile again."
	MessageProfileSwitched = "The active profile changed."
	MessageNotFromLantern  = "This request must originate from Lantern."
	MessageCrossOrigin     = "Cross-origin requests are not allowed."
	MessageOwnerOnly       = "This action requires the household owner."
	MessageDemoAdmin       = "Demo profiles cannot use server administration. Use a native administrator account."
	MessageSignInHousehold = "Sign in to that household first."
	MessageTooManyAttempts = "Too many attempts. Please try again in a minute."
	MessageInternal        = "Lantern could not complete this request."
	MessageBusy            = "Lantern is busy right now. Try again in a moment."
	MessageNativeAdmin     = "Use a native administrator account to manage households."
)

func invalidFields() error {
	return Fail(400, MessageInvalidFields)
}

var ErrUnproven = errors.New("api: stored data is in a form Go has not proven it reads as Node does")

func UnprovenData() error {
	return &Error{Status: 409, Code: "standalone-data-unavailable", Message: "This operation needs stored data that this standalone Lantern server cannot interpret."}
}

func nativeUnavailable() error {
	return &Error{Status: 503, Code: "native-route-unavailable", Message: "This operation is unavailable in the server's current configuration."}
}

func Busy() error {
	return busy()
}
